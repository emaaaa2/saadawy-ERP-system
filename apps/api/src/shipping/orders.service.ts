import { HttpStatus, Injectable } from '@nestjs/common';
import { OrderStatus, Prisma } from '@prisma/client';
import { computeInvoice, money as toMoney, normalizeEgyptPhone, sum, type DiscountInput } from '@saadawy/shared';
import { z } from 'zod';
import { AuditContext, AuditService } from '../audit/audit.service';
import { assertBranchAccess } from '../auth/auth.guard';
import { AuthUser } from '../auth/auth.types';
import { AppError } from '../common/errors';
import { branchDocument, nextInvoiceNumber, nextSequence } from '../common/sequences';
import { conflict, notFound } from '../common/validation';
import { ledgerCodeOf, moveMoney, ONLINE_METHOD_EN } from '../finance/cash';
import { ACCOUNTS, cairoDate, postJournal } from '../finance/ledger';
import { applyMovement, defaultLocation, insufficientStock } from '../inventory/inventory.engine';
import { SalesService } from '../pos/sales.service';
import { VouchersService } from '../pos/vouchers.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';

type Tx = Prisma.TransactionClient;
const D = (v: { toString(): string } | string | number) => new Prisma.Decimal(v.toString());
const ZERO = new Prisma.Decimal(0);
const round2 = (v: Prisma.Decimal) => v.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

const decimal = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d+(\.\d{1,2})?$/.test(v), 'رقم غير صحيح');
const discount = z.object({ type: z.enum(['PERCENT', 'AMOUNT']), value: decimal }).nullable().optional();
const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null));

export const orderSchema = z.object({
  source: z.enum(['WEBSITE', 'SOCIAL_MEDIA', 'PHONE', 'OTHER']).default('PHONE'),
  externalOrderId: text(60),
  customerId: z.string().uuid().optional().nullable(),
  customerName: z.string().trim().min(2, 'اكتب اسم العميل').max(120),
  phone: z.string().trim().min(1, 'رقم الهاتف مطلوب').max(30),
  phone2: text(30),
  governorate: z.string().trim().min(2, 'اختر المحافظة').max(60),
  area: text(120),
  address: z.string().trim().min(5, 'اكتب العنوان بالتفصيل').max(500),
  items: z
    .array(z.object({ variantId: z.string().uuid(), quantity: z.number().int().positive('الكمية يجب أن تكون أكبر من صفر').max(10_000), discount }))
    .min(1, 'الأوردر فارغ')
    .max(200),
  orderDiscount: discount,
  shippingFee: decimal.default('0'),
  customerNotes: text(1000),
  internalNotes: text(1000),
  approvalToken: z.string().max(2000).optional().nullable(),
});

export const orderPatchSchema = z.object({
  customerName: z.string().trim().min(2).max(120).optional(),
  phone: z.string().trim().max(30).optional(),
  phone2: text(30),
  governorate: z.string().trim().min(2).max(60).optional(),
  area: text(120),
  address: z.string().trim().min(5).max(500).optional(),
  shippingFee: decimal.optional(),
  customerNotes: text(1000),
  internalNotes: text(1000),
  version: z.number().int(),
});

export const listOrdersSchema = z.object({
  q: z.string().trim().max(60).optional(),
  status: z.nativeEnum(OrderStatus).optional(),
  collectionStatus: z.enum(['UNPAID', 'PARTIALLY_PAID', 'PAID', 'PENDING_WITH_CARRIER', 'COLLECTED_FROM_CARRIER', 'REFUNDED']).optional(),
  source: z.enum(['POS', 'WEBSITE', 'SOCIAL_MEDIA', 'PHONE', 'OTHER']).optional(),
  shippingCompanyId: z.string().uuid().optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

export const statusSchema = z.object({ status: z.enum(['PREPARING', 'READY_TO_SHIP', 'OUT_FOR_DELIVERY']), note: text(500) });
export const shipSchema = z.object({ shippingCompanyId: z.string().uuid(), trackingNumber: text(80), shippingCost: decimal.optional().nullable(), note: text(500) });
export const deliverSchema = z.object({
  /** Delivered quantity per order line; omitted = everything was delivered. */
  items: z.array(z.object({ itemId: z.string().uuid(), quantity: z.number().int().min(0) })).optional(),
  note: text(500),
});
export const noteSchema = z.object({ note: text(500) });
export const cancelOrderSchema = z.object({ reason: z.string().trim().min(3, 'اكتب سبب الإلغاء').max(500) });
export const orderPaymentSchema = z.object({
  methodId: z.string().uuid(),
  amount: decimal.refine((v) => Number(v) > 0, 'المبلغ يجب أن يكون أكبر من صفر'),
  reference: text(100),
});

/** Allowed manual moves of the simple (no stock / no money) statuses. */
const SIMPLE_MOVES: Record<'PREPARING' | 'READY_TO_SHIP' | 'OUT_FOR_DELIVERY', OrderStatus[]> = {
  PREPARING: ['CONFIRMED'],
  READY_TO_SHIP: ['CONFIRMED', 'PREPARING'],
  OUT_FOR_DELIVERY: ['SHIPPED'],
};
const BEFORE_SHIPPING: OrderStatus[] = ['NEW', 'CONFIRMED', 'PREPARING', 'READY_TO_SHIP'];
const WITH_CARRIER: OrderStatus[] = ['SHIPPED', 'OUT_FOR_DELIVERY'];

const stateError = (status: OrderStatus, action: string) => conflict('ORDER_STATE', `لا يمكن ${action} وحالة الأوردر "${status}"`, { status });

/** Cost of one order line as it left the shelf (same rounding the inventory engine used). */
const shippedCost = (item: { quantity: number; unitCost: Prisma.Decimal | null }) => round2(D(item.unitCost ?? 0).times(item.quantity));

/**
 * Shipping orders (R18, decision D13):
 *  NEW → CONFIRMED (stock reserved) → PREPARING → READY_TO_SHIP → SHIPPED (stock → "goods with carrier" 1210)
 *  → OUT_FOR_DELIVERY → DELIVERED (revenue + COGS; COD becomes owed by the carrier 1310) or REJECTED → returned to stock.
 * Customer money paid before delivery waits in 2400 "customer deposits"; COD never touches a cash box before settlement.
 */
@Injectable()
export class OrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly sales: SalesService,
    private readonly notifications: NotificationsService,
    private readonly vouchers: VouchersService,
  ) {}

  /** One alert per order: a rejection and the later return update the same row. */
  private failed(tx: Tx, o: { id: string; number: string; customerName: string; branchId: string }, to: OrderStatus) {
    const ar: Record<string, string> = { REJECTED: 'العميل رفض الاستلام', RETURNED_FULL: 'الشحنة رجعت للمحل بالكامل', RETURNED_PARTIAL: 'جزء من الشحنة رجع للمحل' };
    const en: Record<string, string> = { REJECTED: 'customer refused delivery', RETURNED_FULL: 'parcel fully returned', RETURNED_PARTIAL: 'parcel partly returned' };
    return this.notifications.raiseSafe(tx, 'ORDER_FAILED', {
      key: o.id,
      titleAr: `أوردر ${o.number} (${o.customerName}): ${ar[to]}`,
      titleEn: `Order ${o.number} (${o.customerName}): ${en[to]}`,
      link: `/orders/${o.id}`,
      data: { status: to },
      refType: 'ShippingOrder',
      refId: o.id,
      branchId: o.branchId,
    });
  }

  // ───────────────────────── helpers ─────────────────────────

  /** Row-locks the order for the rest of the transaction: two users can never move the same order at once. */
  private async lock(tx: Tx, user: AuthUser, id: string) {
    await tx.$queryRaw`SELECT id FROM shipping_orders WHERE id = ${id}::uuid FOR UPDATE`;
    const order = await tx.shippingOrder.findUnique({ where: { id }, include: { items: { orderBy: { lineNo: 'asc' } }, branch: true } });
    if (!order) throw notFound('الأوردر');
    assertBranchAccess(user, order.branchId);
    return order;
  }

  private async history(tx: Tx, orderId: string, from: OrderStatus | null, to: OrderStatus, userId: string, note?: string | null, collectionStatus?: Prisma.OrderStatusHistoryCreateManyInput['collectionStatus']) {
    await tx.orderStatusHistory.create({ data: { orderId, fromStatus: from, toStatus: to, note: note ?? null, userId, collectionStatus: collectionStatus ?? null } });
  }

  private async reserve(tx: Tx, orderId: string, locationId: string, item: { id: string; variantId: string; quantity: number; nameSnapshot: string }) {
    const rows = await tx.$queryRaw<{ reserved: number }[]>`
      UPDATE inventory_balances SET "reserved" = "reserved" + ${item.quantity}, "updatedAt" = now()
      WHERE "variantId" = ${item.variantId}::uuid AND "locationId" = ${locationId}::uuid AND "onHand" - "reserved" >= ${item.quantity}
      RETURNING "reserved"`;
    if (rows.length === 0) {
      const bal = await tx.inventoryBalance.findUnique({ where: { variantId_locationId: { variantId: item.variantId, locationId } } });
      const e = insufficientStock(item.variantId, bal ? bal.onHand - bal.reserved : 0, item.quantity);
      e.message = `"${item.nameSnapshot}": ${e.message}`;
      throw e;
    }
    await tx.stockReservation.create({ data: { variantId: item.variantId, locationId, quantity: item.quantity, refType: 'SHIPPING_ORDER', refId: orderId, refLineId: item.id } });
  }

  /** Gives reserved quantities back (cancel) or hands them to the shipment (ship). */
  private async releaseReservations(tx: Tx, orderId: string, status: 'RELEASED' | 'CONSUMED') {
    const active = await tx.stockReservation.findMany({ where: { refType: 'SHIPPING_ORDER', refId: orderId, status: 'ACTIVE' } });
    for (const r of active) {
      await tx.$executeRaw`
        UPDATE inventory_balances SET "reserved" = "reserved" - ${r.quantity}, "updatedAt" = now()
        WHERE "variantId" = ${r.variantId}::uuid AND "locationId" = ${r.locationId}::uuid`;
      await tx.stockReservation.update({ where: { id: r.id }, data: { status, closedAt: new Date() } });
    }
    return active;
  }

  private async methodAccount(tx: Tx, methodId: string, branchId: string) {
    const m = await tx.paymentMethod.findUnique({ where: { id: methodId } });
    if (!m || !m.isActive) throw new AppError('VALIDATION_FAILED', 'طريقة دفع غير متاحة', HttpStatus.UNPROCESSABLE_ENTITY);
    let accountId = m.financialAccountId;
    if (!accountId) {
      // Cash for a shipping order goes to the branch's main cash box (there is no till / shift here).
      const main = await tx.financialAccount.findFirst({ where: { type: 'CASH_BOX', isDefault: true, status: 'ACTIVE', OR: [{ branchId }, { branchId: null }] }, orderBy: { createdAt: 'asc' } });
      accountId = main?.id ?? null;
    }
    if (!accountId) throw conflict('METHOD_NO_ACCOUNT', `طريقة الدفع ${m.nameAr} غير مربوطة بحساب`);
    return { method: m, accountId };
  }

  /** Money (not voucher value) still held for this order in 2400: the only part that can be paid back. */
  private moneyHeld(o: { prepaidAmount: Prisma.Decimal; depositApplied: Prisma.Decimal; voucherApplied: Prisma.Decimal }) {
    return o.depositApplied.isZero() ? o.prepaidAmount.minus(o.voucherApplied) : o.prepaidAmount.minus(o.depositApplied);
  }

  /** The order died before the customer got it: a purchase voucher that paid part of it goes back to the customer. */
  private async releaseVoucher(tx: Tx, ctx: AuditContext, id: string, userId: string) {
    const o = await tx.shippingOrder.findUniqueOrThrow({ where: { id } });
    if (!o.voucherId) return;
    await this.vouchers.releaseFromOrderInTx(tx, ctx, o, userId);
    const prepaid = o.prepaidAmount.minus(o.voucherApplied);
    const collectionStatus = this.collectionAfterDeposit(prepaid, o.grandTotal, false);
    await tx.shippingOrder.update({ where: { id }, data: { voucherId: null, voucherApplied: D(0), prepaidAmount: prepaid, codAmount: o.grandTotal.minus(prepaid), collectionStatus } });
    await this.history(tx, id, o.status, o.status, userId, `القسيمة رجعت فعالة للعميل (${o.voucherApplied.toFixed(2)})`, collectionStatus);
  }

  private collectionAfterDeposit(prepaid: Prisma.Decimal, grand: Prisma.Decimal, hadMoney: boolean) {
    if (prepaid.isZero()) return hadMoney ? 'REFUNDED' : 'UNPAID';
    return prepaid.greaterThanOrEqualTo(grand) ? 'PAID' : 'PARTIALLY_PAID';
  }

  // ───────────────────────── create / edit ─────────────────────────

  async create(user: AuthUser, ctx: AuditContext, input: z.infer<typeof orderSchema>) {
    const phone = normalizeEgyptPhone(input.phone);
    if (!phone) throw new AppError('VALIDATION_FAILED', 'رقم الهاتف غير صحيح', HttpStatus.UNPROCESSABLE_ENTITY, { fields: { phone: 'رقم الهاتف غير صحيح' } });
    const phone2 = input.phone2 ? normalizeEgyptPhone(input.phone2) : null;
    if (input.phone2 && !phone2) throw new AppError('VALIDATION_FAILED', 'رقم الهاتف غير صحيح', HttpStatus.UNPROCESSABLE_ENTITY, { fields: { phone2: 'رقم الهاتف غير صحيح' } });

    return this.prisma.$transaction(async (tx) => {
      if (input.externalOrderId) {
        const dup = await tx.shippingOrder.findUnique({ where: { externalOrderId: input.externalOrderId } });
        if (dup) throw conflict('ORDER_EXISTS', `الأوردر مسجل بالفعل برقم ${dup.number}`, { orderId: dup.id });
      }
      const location = await defaultLocation(tx, user.isSuperAdmin ? undefined : user.branches[0]?.id);
      assertBranchAccess(user, location.branchId);

      // Customer: the one chosen, or the one with this phone, or a new one (R17: one customer per phone).
      let customer = input.customerId ? await tx.customer.findUnique({ where: { id: input.customerId } }) : null;
      if (input.customerId && !customer) throw notFound('العميل');
      customer ??= await tx.customer.findUnique({ where: { phone } });
      if (!customer) {
        const code = Number((await nextSequence(tx, 'CUSTOMER', { padding: 0, start: 1 })).value);
        customer = await tx.customer.create({ data: { code, name: input.customerName, phone, phone2 } });
        await this.audit.record(tx, ctx, { action: 'customer.create', entityType: 'Customer', entityId: customer.id, after: { code, name: customer.name, phone } });
      }
      const known = await tx.customerAddress.findFirst({ where: { customerId: customer.id, governorate: input.governorate, address: input.address } });
      if (!known) {
        const count = await tx.customerAddress.count({ where: { customerId: customer.id } });
        await tx.customerAddress.create({ data: { customerId: customer.id, governorate: input.governorate, area: input.area, address: input.address, isDefault: count === 0 } });
      }

      // Prices from the server; same discount rules as the till.
      const priced = await this.sales.priceLines(
        tx,
        input.items.map((i) => ({ variantId: i.variantId, quantity: i.quantity, discount: i.discount })),
      );
      const calc = computeInvoice(
        priced.map((p, n) => ({ key: String(n), quantity: p.input.quantity, unitPrice: p.unitPrice.toString(), discount: (p.input.discount ?? null) as DiscountInput })),
        (input.orderDiscount ?? null) as DiscountInput,
      );
      this.sales.checkDiscounts(
        user,
        input.approvalToken,
        calc.lines.map((l, n) => ({ gross: l.gross, discount: l.lineDiscount.plus(l.allocatedInvoiceDiscount), productMax: priced[n]!.variant.product.maxDiscountPercent, name: priced[n]!.name })),
      );
      const fee = toMoney(input.shippingFee);
      const grand = calc.grandTotal.plus(fee);
      const number = (await branchDocument(tx, 'ORD', location.branch.code)).formatted;
      const order = await tx.shippingOrder.create({
        data: {
          number,
          source: input.source,
          externalOrderId: input.externalOrderId,
          branchId: location.branchId,
          customerId: customer.id,
          customerName: input.customerName,
          phone,
          phone2,
          governorate: input.governorate,
          area: input.area,
          address: input.address,
          itemsTotal: D(calc.subtotal.toFixed(2)),
          discountTotal: D(calc.lineDiscountTotal.plus(calc.invoiceDiscountTotal).toFixed(2)),
          shippingFee: D(fee.toFixed(2)),
          grandTotal: D(grand.toFixed(2)),
          codAmount: D(grand.toFixed(2)),
          customerNotes: input.customerNotes,
          internalNotes: input.internalNotes,
          createdById: user.id,
          items: {
            create: priced.map((p, n) => ({
              lineNo: n + 1,
              variantId: p.variant.id,
              quantity: p.input.quantity,
              unitPrice: D(calc.lines[n]!.unitPrice.toFixed(2)),
              discount: D(calc.lines[n]!.lineDiscount.toFixed(2)),
              netTotal: D(calc.lines[n]!.netTotal.toFixed(2)),
              nameSnapshot: p.name,
            })),
          },
        },
      });
      await this.history(tx, order.id, null, 'NEW', user.id, null, 'UNPAID');
      await this.audit.record(tx, ctx, { action: 'order.create', entityType: 'ShippingOrder', entityId: order.id, after: { number, source: input.source, grandTotal: order.grandTotal.toFixed(2), items: input.items } });
      return { id: order.id, number };
    });
  }

  /** Contact / address / fee corrections before the parcel leaves. Items are not edited: cancel and re-create instead. */
  async update(user: AuthUser, ctx: AuditContext, id: string, input: z.infer<typeof orderPatchSchema>) {
    return this.prisma.$transaction(async (tx) => {
      const o = await this.lock(tx, user, id);
      if (o.version !== input.version) throw conflict('VERSION_MISMATCH', 'الأوردر اتعدل من مستخدم آخر، حدّث الصفحة');
      if (!BEFORE_SHIPPING.includes(o.status)) throw stateError(o.status, 'تعديل الأوردر بعد الشحن');
      const data: Prisma.ShippingOrderUpdateInput = { version: { increment: 1 } };
      if (input.customerName !== undefined) data.customerName = input.customerName;
      if (input.phone !== undefined) {
        const p = normalizeEgyptPhone(input.phone);
        if (!p) throw new AppError('VALIDATION_FAILED', 'رقم الهاتف غير صحيح', HttpStatus.UNPROCESSABLE_ENTITY, { fields: { phone: 'رقم الهاتف غير صحيح' } });
        data.phone = p;
      }
      if (input.phone2 !== undefined) data.phone2 = input.phone2 ? normalizeEgyptPhone(input.phone2) : null;
      if (input.governorate !== undefined) data.governorate = input.governorate;
      if (input.area !== undefined) data.area = input.area;
      if (input.address !== undefined) data.address = input.address;
      if (input.customerNotes !== undefined) data.customerNotes = input.customerNotes;
      if (input.internalNotes !== undefined) data.internalNotes = input.internalNotes;
      if (input.shippingFee !== undefined) {
        const grand = o.grandTotal.minus(o.shippingFee).plus(input.shippingFee);
        if (o.prepaidAmount.greaterThan(grand)) throw conflict('PREPAID_EXCEEDS', 'المدفوع مقدمًا أكبر من إجمالي الأوردر بعد التعديل؛ رد الفرق أولًا');
        data.shippingFee = D(input.shippingFee);
        data.grandTotal = grand;
        data.codAmount = grand.minus(o.prepaidAmount);
      }
      const after = await tx.shippingOrder.update({ where: { id }, data });
      await this.audit.record(tx, ctx, {
        action: 'order.update',
        entityType: 'ShippingOrder',
        entityId: id,
        before: { phone: o.phone, address: o.address, governorate: o.governorate, shippingFee: o.shippingFee.toFixed(2) },
        after: { phone: after.phone, address: after.address, governorate: after.governorate, shippingFee: after.shippingFee.toFixed(2) },
      });
      return { ok: true, version: after.version };
    });
  }

  // ───────────────────────── stock steps ─────────────────────────

  async confirm(user: AuthUser, ctx: AuditContext, id: string, note: string | null) {
    return this.prisma.$transaction(async (tx) => {
      const o = await this.lock(tx, user, id);
      if (o.status !== 'NEW' && o.status !== 'CONFLICT') throw stateError(o.status, 'تأكيد الأوردر');
      const location = await defaultLocation(tx, o.branchId);
      // Reservation (R18): the till and other orders can no longer sell these units, but nothing leaves the shelf yet.
      for (const item of o.items) await this.reserve(tx, o.id, location.id, item);
      await tx.shippingOrder.update({ where: { id }, data: { status: 'CONFIRMED', version: { increment: 1 } } });
      await this.history(tx, id, o.status, 'CONFIRMED', user.id, note);
      await this.audit.record(tx, ctx, { action: 'order.confirm', entityType: 'ShippingOrder', entityId: id, after: { number: o.number } });
      return { ok: true };
    });
  }

  async setStatus(user: AuthUser, ctx: AuditContext, id: string, input: z.infer<typeof statusSchema>) {
    return this.prisma.$transaction(async (tx) => {
      const o = await this.lock(tx, user, id);
      if (!SIMPLE_MOVES[input.status].includes(o.status)) throw stateError(o.status, 'تغيير الحالة');
      await tx.shippingOrder.update({ where: { id }, data: { status: input.status, version: { increment: 1 } } });
      await this.history(tx, id, o.status, input.status, user.id, input.note);
      await this.audit.record(tx, ctx, { action: 'order.status', entityType: 'ShippingOrder', entityId: id, before: { status: o.status }, after: { status: input.status } });
      return { ok: true };
    });
  }

  /** Handed to the carrier: reservation → real stock-out, value moves from inventory (1200) to goods with carriers (1210). */
  async ship(user: AuthUser, ctx: AuditContext, id: string, input: z.infer<typeof shipSchema>) {
    return this.prisma.$transaction(async (tx) => {
      const o = await this.lock(tx, user, id);
      if (!['CONFIRMED', 'PREPARING', 'READY_TO_SHIP'].includes(o.status)) throw stateError(o.status, 'شحن الأوردر (أكده أولًا لحجز البضاعة)');
      const company = await tx.shippingCompany.findUnique({ where: { id: input.shippingCompanyId } });
      if (!company || company.status !== 'ACTIVE') throw notFound('شركة الشحن');
      const reservations = await this.releaseReservations(tx, id, 'CONSUMED');
      const locationOf = new Map(reservations.map((r) => [r.refLineId, r.locationId]));
      const fallback = (await defaultLocation(tx, o.branchId)).id;
      let cost = ZERO;
      for (const item of o.items) {
        const mv = await applyMovement(tx, {
          variantId: item.variantId,
          locationId: locationOf.get(item.id) ?? fallback,
          type: 'SHIPMENT_OUT',
          quantity: -item.quantity,
          refType: 'SHIPPING_ORDER',
          refId: id,
          refLineId: item.id,
          reason: o.number,
          userId: user.id,
        });
        cost = cost.plus(mv.totalCost);
        await tx.shippingOrderItem.update({ where: { id: item.id }, data: { unitCost: mv.unitCost } });
      }
      await postJournal(tx, {
        branchId: o.branchId,
        refType: 'SHIPPING_ORDER',
        refId: id,
        memo: `شحن ${o.number} — ${company.name}`,
        createdById: user.id,
        lines: [
          { account: ACCOUNTS.GOODS_WITH_CARRIERS, debit: cost, shippingCompanyId: company.id },
          { account: ACCOUNTS.INVENTORY, credit: cost },
        ],
      });
      let shippingCost: Prisma.Decimal | null = input.shippingCost ? D(input.shippingCost) : null;
      if (!shippingCost) {
        const zone = await tx.shippingZone.findFirst({ where: { governorate: o.governorate, area: null }, include: { rates: true } });
        const rate = zone?.rates.find((r) => r.companyId === company.id) ?? zone?.rates.find((r) => r.companyId === null);
        shippingCost = rate?.carrierCost ?? null;
      }
      await tx.shippingOrder.update({
        where: { id },
        data: { status: 'SHIPPED', shippingCompanyId: company.id, trackingNumber: input.trackingNumber, shippingCost, costTotal: cost, shippedAt: new Date(), version: { increment: 1 } },
      });
      await this.history(tx, id, o.status, 'SHIPPED', user.id, input.note ?? `${company.name}${input.trackingNumber ? ` — ${input.trackingNumber}` : ''}`);
      await this.audit.record(tx, ctx, { action: 'order.ship', entityType: 'ShippingOrder', entityId: id, after: { number: o.number, company: company.name, trackingNumber: input.trackingNumber, cost: cost.toFixed(2) } });
      return { ok: true };
    });
  }

  /**
   * Delivered (fully or partly): the sale is recognised now (D13) as a SHIPPING invoice. Deposits move from 2400 to revenue,
   * the rest (COD) is owed by the carrier (1310) — it reaches a cash box only through a carrier settlement.
   */
  async deliver(user: AuthUser, ctx: AuditContext, id: string, input: z.infer<typeof deliverSchema>) {
    return this.prisma.$transaction(async (tx) => {
      const o = await this.lock(tx, user, id);
      if (!WITH_CARRIER.includes(o.status)) throw stateError(o.status, 'تسجيل التسليم');
      const wanted = new Map((input.items ?? []).map((i) => [i.itemId, i.quantity]));
      for (const key of wanted.keys()) if (!o.items.some((i) => i.id === key)) throw new AppError('VALIDATION_FAILED', 'بند غير موجود في الأوردر', HttpStatus.UNPROCESSABLE_ENTITY);

      const lines = o.items.map((item) => {
        const dq = input.items ? (wanted.get(item.id) ?? 0) : item.quantity;
        if (dq > item.quantity) throw new AppError('VALIDATION_FAILED', `"${item.nameSnapshot}": الكمية المسلمة أكبر من المشحونة`, HttpStatus.UNPROCESSABLE_ENTITY);
        const ratio = D(dq).dividedBy(item.quantity);
        const gross = item.unitPrice.times(dq);
        const allocFull = item.unitPrice.times(item.quantity).minus(item.discount).minus(item.netTotal);
        const own = dq === item.quantity ? item.discount : round2(item.discount.times(ratio));
        const alloc = dq === item.quantity ? allocFull : round2(allocFull.times(ratio));
        const net = Prisma.Decimal.max(gross.minus(own).minus(alloc), ZERO);
        const cost = dq === item.quantity ? shippedCost(item) : round2(D(item.unitCost ?? 0).times(dq));
        return { item, dq, gross, own, alloc, net, cost };
      });
      const delivered = lines.filter((l) => l.dq > 0);
      if (delivered.length === 0) throw new AppError('VALIDATION_FAILED', 'لم يتم تسليم أي قطعة — استخدم "رفض الاستلام"', HttpStatus.UNPROCESSABLE_ENTITY);

      const itemsRevenue = sum(delivered.map((l) => l.net.toString()));
      const revenue = itemsRevenue.plus(o.shippingFee.toString());
      // The voucher covered more than what was delivered: the difference comes back as a new voucher, like a return.
      const over = o.prepaidAmount.minus(revenue.toFixed(2));
      const backAsVoucher = over.greaterThan(0) ? Prisma.Decimal.min(over, o.voucherApplied) : ZERO;
      const voucherApplied = o.voucherApplied.minus(backAsVoucher);
      let newVoucher: string | null = null;
      if (backAsVoucher.greaterThan(0)) {
        const used = await tx.purchaseVoucher.findUniqueOrThrow({ where: { id: o.voucherId! } });
        const [today, last] = [cairoDate(), used.expiresAt].map((d) => d.toISOString().slice(0, 10)) as [string, string];
        const v = await this.vouchers.issueInTx(tx, ctx, { source: 'RETURN', amount: backAsVoucher, customer: { name: o.customerName, phone: o.phone }, expiresAt: last > today ? last : today, branchId: o.branchId, userId: user.id, notes: `باقي ${used.code} بعد تسليم جزء من ${o.number}` });
        newVoucher = v.code;
        await postJournal(tx, {
          branchId: o.branchId,
          refType: 'SHIPPING_ORDER',
          refId: id,
          memo: `قسيمة ${v.code} بقيمة اللي ما اتسلمش من ${o.number}`,
          createdById: user.id,
          lines: [
            { account: ACCOUNTS.CUSTOMER_DEPOSITS, debit: backAsVoucher, customerId: o.customerId ?? undefined },
            { account: ACCOUNTS.PURCHASE_VOUCHERS, credit: backAsVoucher },
          ],
        });
      }
      const prepaidD = o.prepaidAmount.minus(backAsVoucher);
      const prepaid = toMoney(prepaidD.toString());
      if (prepaid.greaterThan(revenue)) {
        throw conflict('PREPAID_EXCEEDS', `العميل دفع مقدمًا ${prepaid.toFixed(2)} وقيمة المسلَّم ${revenue.toFixed(2)} فقط؛ رد الفرق أولًا`, { refundable: prepaid.minus(revenue).toFixed(2) });
      }
      const codDue = revenue.minus(prepaid);
      const cost = sum(delivered.map((l) => l.cost.toString()));

      const invoiceId = crypto.randomUUID();
      const number = (await nextInvoiceNumber(tx)).formatted;
      const journalEntryId = await postJournal(tx, {
        branchId: o.branchId,
        refType: 'SALES_INVOICE',
        refId: invoiceId,
        memo: `${number} — تسليم ${o.number}`,
        createdById: user.id,
        lines: [
          { account: ACCOUNTS.CUSTOMER_DEPOSITS, debit: prepaid.toFixed(2), customerId: o.customerId ?? undefined },
          { account: ACCOUNTS.CARRIER_RECEIVABLES, debit: codDue.toFixed(2), shippingCompanyId: o.shippingCompanyId ?? undefined },
          { account: ACCOUNTS.SALES, credit: itemsRevenue.toFixed(2) },
          { account: ACCOUNTS.SHIPPING_REVENUE, credit: o.shippingFee },
          { account: ACCOUNTS.COGS, debit: cost.toFixed(2) },
          { account: ACCOUNTS.GOODS_WITH_CARRIERS, credit: cost.toFixed(2), shippingCompanyId: o.shippingCompanyId ?? undefined },
        ],
      });
      await tx.salesInvoice.create({
        data: {
          id: invoiceId,
          number,
          idempotencyKey: crypto.randomUUID(),
          branchId: o.branchId,
          createdById: user.id,
          salespersonId: user.employeeId ?? null,
          customerId: o.customerId,
          customerName: o.customerName,
          customerPhone: o.phone,
          channel: 'SHIPPING',
          shippingOrderId: o.id,
          status: 'POSTED',
          subtotal: D(sum(delivered.map((l) => l.gross.toString())).toFixed(2)),
          lineDiscountTotal: D(sum(delivered.map((l) => l.own.toString())).toFixed(2)),
          invoiceDiscountTotal: D(sum(delivered.map((l) => l.alloc.toString())).toFixed(2)),
          shippingFee: o.shippingFee,
          grandTotal: D(revenue.toFixed(2)),
          paidTotal: prepaidD.minus(voucherApplied),
          voucherId: o.voucherId,
          voucherApplied,
          costTotal: D(cost.toFixed(2)),
          notes: `أوردر شحن ${o.number}`,
          postedAt: new Date(),
        },
      });
      await tx.salesItem.createMany({
        data: delivered.map((l, n) => ({
          invoiceId,
          lineNo: n + 1,
          variantId: l.item.variantId,
          quantity: l.dq,
          unitPrice: l.item.unitPrice,
          lineDiscount: D(l.own.toFixed(2)),
          allocatedInvoiceDiscount: D(l.alloc.toFixed(2)),
          netTotal: D(l.net.toFixed(2)),
          unitCost: l.item.unitCost ?? ZERO,
          nameSnapshot: l.item.nameSnapshot,
        })),
      });
      for (const l of lines) await tx.shippingOrderItem.update({ where: { id: l.item.id }, data: { deliveredQty: l.dq } });
      const collectionStatus = codDue.greaterThan(0) ? 'PENDING_WITH_CARRIER' : 'PAID';
      await tx.shippingOrder.update({
        where: { id },
        data: { status: 'DELIVERED', collectionStatus, codDue: D(codDue.toFixed(2)), prepaidAmount: prepaidD, voucherApplied, depositApplied: prepaidD, deliveredAt: new Date(), version: { increment: 1 } },
      });
      const partial = lines.some((l) => l.dq < l.item.quantity);
      await this.history(tx, id, o.status, 'DELIVERED', user.id, [input.note ?? (partial ? 'تسليم جزئي' : null), newVoucher ? `قسيمة جديدة للعميل ${newVoucher} بـ ${backAsVoucher.toFixed(2)}` : null].filter(Boolean).join(' — ') || null, collectionStatus);
      await this.audit.record(tx, ctx, {
        action: 'order.deliver',
        entityType: 'ShippingOrder',
        entityId: id,
        after: { number: o.number, invoice: number, revenue: revenue.toFixed(2), codDue: codDue.toFixed(2), partial, journalEntryId },
      });
      return { ok: true, invoiceId, invoiceNumber: number, voucherCode: newVoucher };
    });
  }

  async reject(user: AuthUser, ctx: AuditContext, id: string, note: string | null) {
    return this.prisma.$transaction(async (tx) => {
      const o = await this.lock(tx, user, id);
      if (!WITH_CARRIER.includes(o.status)) throw stateError(o.status, 'تسجيل رفض الاستلام');
      await tx.shippingOrder.update({ where: { id }, data: { status: 'REJECTED', version: { increment: 1 } } });
      await this.history(tx, id, o.status, 'REJECTED', user.id, note);
      await this.releaseVoucher(tx, ctx, id, user.id);
      await this.failed(tx, o, 'REJECTED');
      await this.audit.record(tx, ctx, { action: 'order.reject', entityType: 'ShippingOrder', entityId: id, after: { number: o.number, note } });
      return { ok: true };
    });
  }

  /** The carrier brought back what was not delivered: back to the shelf at the cost it left with (1210 → 1200). */
  async receiveReturn(user: AuthUser, ctx: AuditContext, id: string, note: string | null) {
    return this.prisma.$transaction(async (tx) => {
      const o = await this.lock(tx, user, id);
      if (![...WITH_CARRIER, 'REJECTED', 'DELIVERED'].includes(o.status)) throw stateError(o.status, 'استلام المرتجع');
      const pending = o.items.map((i) => ({ item: i, qty: i.quantity - i.deliveredQty - i.returnedQty })).filter((p) => p.qty > 0);
      if (pending.length === 0) throw conflict('NOTHING_TO_RETURN', 'لا توجد قطع عند شركة الشحن لهذا الأوردر');
      const location = await defaultLocation(tx, o.branchId);
      let cost = ZERO;
      for (const p of pending) {
        // Whatever of this line's shipped value was not delivered comes back — to the cent.
        const lineCost = shippedCost(p.item).minus(p.item.deliveredQty === 0 ? 0 : round2(D(p.item.unitCost ?? 0).times(p.item.deliveredQty)));
        await applyMovement(tx, {
          variantId: p.item.variantId,
          locationId: location.id,
          type: 'SHIPMENT_RETURN',
          quantity: p.qty,
          unitCost: p.item.unitCost ?? undefined,
          refType: 'SHIPPING_ORDER',
          refId: id,
          refLineId: p.item.id,
          reason: `مرتجع ${o.number}`,
          userId: user.id,
        });
        cost = cost.plus(lineCost);
        await tx.shippingOrderItem.update({ where: { id: p.item.id }, data: { returnedQty: { increment: p.qty } } });
      }
      await postJournal(tx, {
        branchId: o.branchId,
        refType: 'SHIPPING_ORDER',
        refId: id,
        memo: `مرتجع شحن ${o.number}`,
        createdById: user.id,
        lines: [
          { account: ACCOUNTS.INVENTORY, debit: cost },
          { account: ACCOUNTS.GOODS_WITH_CARRIERS, credit: cost, shippingCompanyId: o.shippingCompanyId ?? undefined },
        ],
      });
      const anyDelivered = o.items.some((i) => i.deliveredQty > 0);
      const to: OrderStatus = anyDelivered ? 'RETURNED_PARTIAL' : 'RETURNED_FULL';
      await tx.shippingOrder.update({ where: { id }, data: { status: to, version: { increment: 1 } } });
      await this.history(tx, id, o.status, to, user.id, note);
      if (!anyDelivered) await this.releaseVoucher(tx, ctx, id, user.id);
      await this.failed(tx, o, to);
      await this.audit.record(tx, ctx, { action: 'order.return_received', entityType: 'ShippingOrder', entityId: id, after: { number: o.number, items: pending.map((p) => ({ itemId: p.item.id, qty: p.qty })), cost: cost.toFixed(2) } });
      return { ok: true, status: to };
    });
  }

  async cancel(user: AuthUser, ctx: AuditContext, id: string, reason: string) {
    return this.prisma.$transaction(async (tx) => {
      const o = await this.lock(tx, user, id);
      if (!BEFORE_SHIPPING.includes(o.status) && o.status !== 'CONFLICT') throw stateError(o.status, 'إلغاء الأوردر بعد الشحن (سجّل رفض الاستلام ثم المرتجع)');
      const money = this.moneyHeld(o);
      if (money.greaterThan(0)) throw conflict('DEPOSIT_NOT_REFUNDED', `العميل دفع مقدمًا ${money.toFixed(2)}؛ رد المبلغ أولًا ثم ألغِ الأوردر`);
      const released = await this.releaseReservations(tx, id, 'RELEASED');
      await tx.shippingOrder.update({ where: { id }, data: { status: 'CANCELLED', cancelReason: reason, version: { increment: 1 } } });
      await this.history(tx, id, o.status, 'CANCELLED', user.id, reason);
      await this.releaseVoucher(tx, ctx, id, user.id);
      await this.audit.record(tx, ctx, { action: 'order.cancel', entityType: 'ShippingOrder', entityId: id, after: { number: o.number, reason, releasedReservations: released.length } });
      return { ok: true };
    });
  }

  // ───────────────────────── website orders (phase 16) ─────────────────────────

  /**
   * Imports one website order in ONE transaction, idempotent by its website number:
   * • the prices, discount and shipping fee the customer actually saw and paid;
   * • a card order's money is recorded as prepaid (Paymob account → 2400 deposits), so delivery collects nothing;
   * • stock is reserved at once (D10). If the shop already sold those units, the order is kept as CONFLICT —
   *   nothing is oversold and a person decides (restock + confirm, or cancel).
   */
  async importExternal(
    actor: { id: string; ctx: AuditContext },
    input: {
      externalOrderId: string;
      customerName: string;
      phone: string;
      governorate: string;
      address: string;
      paidOnline: boolean;
      lines: { variantId: string; quantity: number; unitPrice: string; name: string }[];
      discount: string;
      shippingFee: string;
      websiteTotal: string;
      notes: string | null;
      voucher?: { code: string; amount: string } | null;
    },
  ) {
    const phone = normalizeEgyptPhone(input.phone);
    if (!phone) throw new AppError('VALIDATION_FAILED', `رقم هاتف غير صحيح في أوردر الموقع ${input.externalOrderId}`, HttpStatus.UNPROCESSABLE_ENTITY);
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'website-order:' + input.externalOrderId}))`;
      const dup = await tx.shippingOrder.findUnique({ where: { externalOrderId: input.externalOrderId } });
      if (dup) return { orderId: dup.id, number: dup.number, status: dup.status, created: false, conflict: null as string | null };
      const location = await defaultLocation(tx);
      let customer = await tx.customer.findUnique({ where: { phone } });
      if (!customer) {
        const code = Number((await nextSequence(tx, 'CUSTOMER', { padding: 0, start: 1 })).value);
        customer = await tx.customer.create({ data: { code, name: input.customerName, phone } });
      }
      const known = await tx.customerAddress.findFirst({ where: { customerId: customer.id, governorate: input.governorate, address: input.address } });
      if (!known) {
        const count = await tx.customerAddress.count({ where: { customerId: customer.id } });
        await tx.customerAddress.create({ data: { customerId: customer.id, governorate: input.governorate, address: input.address, isDefault: count === 0 } });
      }
      const discount = toMoney(input.discount);
      const calc = computeInvoice(
        input.lines.map((l, n) => ({ key: String(n), quantity: l.quantity, unitPrice: l.unitPrice })),
        discount.greaterThan(0) ? { type: 'AMOUNT', value: discount.toFixed(2) } : null,
      );
      const fee = toMoney(input.shippingFee);
      const grand = calc.grandTotal.plus(fee);
      // What the customer still pays on the website is after the voucher.
      const voucherPart = toMoney(input.voucher?.amount ?? '0');
      const toPay = grand.minus(voucherPart);
      const mismatch = !toPay.equals(toMoney(input.websiteTotal));
      const number = (await branchDocument(tx, 'ORD', location.branch.code)).formatted;
      const order = await tx.shippingOrder.create({
        data: {
          number,
          source: 'WEBSITE',
          externalOrderId: input.externalOrderId,
          branchId: location.branchId,
          customerId: customer.id,
          customerName: input.customerName,
          phone,
          governorate: input.governorate,
          address: input.address,
          itemsTotal: D(calc.subtotal.toFixed(2)),
          discountTotal: D(calc.lineDiscountTotal.plus(calc.invoiceDiscountTotal).toFixed(2)),
          shippingFee: D(fee.toFixed(2)),
          grandTotal: D(grand.toFixed(2)),
          codAmount: D(grand.toFixed(2)),
          customerNotes: input.notes,
          internalNotes: mismatch ? `إجمالي الموقع ${toMoney(input.websiteTotal).toFixed(2)} يختلف عن المحسوب ${toPay.toFixed(2)}` : null,
          createdById: actor.id,
          items: {
            create: input.lines.map((l, n) => ({
              lineNo: n + 1,
              variantId: l.variantId,
              quantity: l.quantity,
              unitPrice: D(calc.lines[n]!.unitPrice.toFixed(2)),
              discount: D(calc.lines[n]!.lineDiscount.toFixed(2)),
              netTotal: D(calc.lines[n]!.netTotal.toFixed(2)),
              nameSnapshot: l.name,
            })),
          },
        },
        include: { items: { orderBy: { lineNo: 'asc' } } },
      });
      await this.history(tx, order.id, null, 'NEW', actor.id, `من الموقع ${input.externalOrderId}`, 'UNPAID');

      let voucherProblem: string | null = null;
      let prepaid = ZERO;
      if (input.voucher) {
        const amount = Prisma.Decimal.min(input.voucher.amount, grand.toFixed(2));
        const r = await this.vouchers.useForOrderInTx(tx, actor.ctx, input.voucher.code, amount, { id: order.id, number: order.number, externalOrderId: input.externalOrderId, branchId: order.branchId, customerId: customer.id, userId: actor.id });
        if (r.reason !== undefined) voucherProblem = `${r.reason} — العميل خصم بيها ${amount.toFixed(2)} على الموقع`;
        else {
          prepaid = r.applied;
          const collectionStatus = this.collectionAfterDeposit(prepaid, order.grandTotal, true);
          await tx.shippingOrder.update({ where: { id: order.id }, data: { voucherId: r.voucherId, voucherApplied: r.applied, prepaidAmount: prepaid, codAmount: order.grandTotal.minus(prepaid), collectionStatus } });
          await this.history(tx, order.id, 'NEW', 'NEW', actor.id, `قسيمة ${input.voucher.code} دفعت ${r.applied.toFixed(2)}`, collectionStatus);
        }
      }

      const paid = order.grandTotal.minus(prepaid);
      if (input.paidOnline && paid.greaterThan(0)) {
        const method = await tx.paymentMethod.findFirst({ where: { kind: 'OTHER', nameEn: ONLINE_METHOD_EN } });
        if (!method?.financialAccountId) throw conflict('METHOD_NO_ACCOUNT', 'طريقة الدفع أونلاين (Paymob) غير موجودة');
        const accountId = method.financialAccountId;
        const journalEntryId = await postJournal(tx, {
          branchId: order.branchId,
          refType: 'SHIPPING_ORDER',
          refId: order.id,
          memo: `مدفوع أونلاين ${order.number} (${input.externalOrderId})`,
          createdById: actor.id,
          lines: [
            { account: await ledgerCodeOf(tx, accountId), debit: paid },
            { account: ACCOUNTS.CUSTOMER_DEPOSITS, credit: paid, customerId: customer.id },
          ],
        });
        await tx.payment.create({ data: { orderId: order.id, methodId: method.id, financialAccountId: accountId, amount: paid, reference: input.externalOrderId, createdById: actor.id } });
        await moveMoney(tx, { accountId, amount: paid, type: 'SALE_RECEIPT', refType: 'SHIPPING_ORDER', refId: order.id, journalEntryId, description: `مدفوع أونلاين ${order.number}`, userId: actor.id });
        await tx.shippingOrder.update({ where: { id: order.id }, data: { prepaidAmount: order.grandTotal, codAmount: D(0), collectionStatus: 'PAID' } });
        await this.history(tx, order.id, 'NEW', 'NEW', actor.id, `مدفوع أونلاين ${paid.toFixed(2)} — ${method.nameAr}`, 'PAID');
      }

      // Reserve now; if the shop got there first, keep the order as CONFLICT instead of overselling.
      // A voucher that turns out not to be good: a person decides before anything is packed.
      let conflictReason: string | null = voucherProblem;
      await tx.$executeRaw`SAVEPOINT reserve_website_order`;
      try {
        if (!conflictReason) for (const item of order.items) await this.reserve(tx, order.id, location.id, item);
        await tx.$executeRaw`RELEASE SAVEPOINT reserve_website_order`;
      } catch (e) {
        if (!(e instanceof AppError) || !['INSUFFICIENT_STOCK'].includes(e.code)) throw e;
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT reserve_website_order`;
        conflictReason = e.message;
      }
      const status: OrderStatus = conflictReason ? 'CONFLICT' : 'CONFIRMED';
      await tx.shippingOrder.update({ where: { id: order.id }, data: { status, version: { increment: 1 } } });
      await this.history(tx, order.id, 'NEW', status, actor.id, conflictReason ?? 'حجز تلقائي لأوردر الموقع');
      await this.audit.record(tx, actor.ctx, {
        action: 'order.import_website',
        entityType: 'ShippingOrder',
        entityId: order.id,
        after: { number, externalOrderId: input.externalOrderId, grandTotal: grand.toFixed(2), paidOnline: input.paidOnline, status, conflict: conflictReason },
      });
      return { orderId: order.id, number, status, created: true, conflict: conflictReason };
    });
  }

  // ───────────────────────── customer money before delivery ─────────────────────────

  /** Deposit / full prepayment (InstaPay, wallet, cash at the shop): cash in, liability 2400 until delivery. */
  async addPayment(user: AuthUser, ctx: AuditContext, id: string, input: z.infer<typeof orderPaymentSchema>) {
    return this.prisma.$transaction(async (tx) => {
      const o = await this.lock(tx, user, id);
      if (![...BEFORE_SHIPPING, ...WITH_CARRIER].includes(o.status)) throw stateError(o.status, 'تسجيل دفعة مقدمة');
      const amount = D(input.amount);
      const remaining = o.grandTotal.minus(o.prepaidAmount);
      if (amount.greaterThan(remaining)) throw conflict('OVERPAID', `المتبقي على الأوردر ${remaining.toFixed(2)} فقط`, { remaining: remaining.toFixed(2) });
      const { method, accountId } = await this.methodAccount(tx, input.methodId, o.branchId);
      const journalEntryId = await postJournal(tx, {
        branchId: o.branchId,
        refType: 'SHIPPING_ORDER',
        refId: id,
        memo: `مقدم ${o.number}`,
        createdById: user.id,
        lines: [
          { account: await ledgerCodeOf(tx, accountId), debit: amount },
          { account: ACCOUNTS.CUSTOMER_DEPOSITS, credit: amount, customerId: o.customerId ?? undefined },
        ],
      });
      await tx.payment.create({ data: { orderId: id, methodId: method.id, financialAccountId: accountId, amount, reference: input.reference, createdById: user.id } });
      await moveMoney(tx, { accountId, amount, type: 'SALE_RECEIPT', refType: 'SHIPPING_ORDER', refId: id, journalEntryId, description: `مقدم ${o.number}`, userId: user.id });
      const prepaid = o.prepaidAmount.plus(amount);
      const collectionStatus = this.collectionAfterDeposit(prepaid, o.grandTotal, true);
      await tx.shippingOrder.update({ where: { id }, data: { prepaidAmount: prepaid, codAmount: o.grandTotal.minus(prepaid), collectionStatus, version: { increment: 1 } } });
      await this.history(tx, id, o.status, o.status, user.id, `دفعة مقدمة ${amount.toFixed(2)} — ${method.nameAr}`, collectionStatus);
      await this.audit.record(tx, ctx, { action: 'order.payment', entityType: 'ShippingOrder', entityId: id, after: { number: o.number, amount: amount.toFixed(2), method: method.nameAr } });
      return { ok: true };
    });
  }

  /** Gives a deposit back (cancelled order, refused parcel, partial delivery). Never more than is still held in 2400. */
  async refund(user: AuthUser, ctx: AuditContext, id: string, input: z.infer<typeof orderPaymentSchema>) {
    return this.prisma.$transaction(async (tx) => {
      const o = await this.lock(tx, user, id);
      const held = this.moneyHeld(o);
      const amount = D(input.amount);
      if (amount.greaterThan(held)) throw conflict('OVER_REFUND', `المبلغ المتاح للرد ${held.toFixed(2)} فقط`, { refundable: held.toFixed(2) });
      const { method, accountId } = await this.methodAccount(tx, input.methodId, o.branchId);
      const journalEntryId = await postJournal(tx, {
        branchId: o.branchId,
        refType: 'SHIPPING_ORDER',
        refId: id,
        memo: `رد مقدم ${o.number}`,
        createdById: user.id,
        lines: [
          { account: ACCOUNTS.CUSTOMER_DEPOSITS, debit: amount, customerId: o.customerId ?? undefined },
          { account: await ledgerCodeOf(tx, accountId), credit: amount },
        ],
      });
      await tx.payment.create({ data: { orderId: id, methodId: method.id, financialAccountId: accountId, amount: amount.negated(), reference: input.reference, createdById: user.id } });
      await moveMoney(tx, { accountId, amount: amount.negated(), type: 'REFUND', refType: 'SHIPPING_ORDER', refId: id, journalEntryId, description: `رد مقدم ${o.number}`, userId: user.id });
      const prepaid = o.prepaidAmount.minus(amount);
      const collectionStatus = this.collectionAfterDeposit(prepaid, o.grandTotal, true);
      await tx.shippingOrder.update({ where: { id }, data: { prepaidAmount: prepaid, codAmount: o.grandTotal.minus(prepaid), collectionStatus, version: { increment: 1 } } });
      await this.history(tx, id, o.status, o.status, user.id, `رد ${amount.toFixed(2)} — ${method.nameAr}`, collectionStatus);
      await this.audit.record(tx, ctx, { action: 'order.refund', entityType: 'ShippingOrder', entityId: id, after: { number: o.number, amount: amount.toFixed(2), method: method.nameAr } });
      return { ok: true };
    });
  }

  // ───────────────────────── queries ─────────────────────────

  async list(user: AuthUser, f: z.infer<typeof listOrdersSchema>) {
    const q = f.q?.trim();
    const phone = q ? normalizeEgyptPhone(q) : null;
    const base: Prisma.ShippingOrderWhereInput = {
      ...(user.isSuperAdmin ? {} : { branchId: { in: user.branches.map((b) => b.id) } }),
      ...(f.collectionStatus ? { collectionStatus: f.collectionStatus } : {}),
      ...(f.source ? { source: f.source } : {}),
      ...(f.shippingCompanyId ? { shippingCompanyId: f.shippingCompanyId } : {}),
      ...(f.from || f.to ? { createdAt: { ...(f.from ? { gte: f.from } : {}), ...(f.to ? { lte: new Date(f.to.getTime() + 86_400_000 - 1) } : {}) } } : {}),
      ...(q
        ? {
            OR: [
              { number: { contains: q, mode: 'insensitive' } },
              { customerName: { contains: q, mode: 'insensitive' } },
              { trackingNumber: { contains: q, mode: 'insensitive' } },
              { externalOrderId: { contains: q, mode: 'insensitive' } },
              ...(phone ? [{ phone }] : []),
            ],
          }
        : {}),
    };
    const where = { ...base, ...(f.status ? { status: f.status } : {}) };
    const [total, items, counts] = await Promise.all([
      this.prisma.shippingOrder.count({ where }),
      this.prisma.shippingOrder.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (f.page - 1) * f.pageSize,
        take: f.pageSize,
        include: { shippingCompany: { select: { name: true } }, _count: { select: { items: true } } },
      }),
      this.prisma.shippingOrder.groupBy({ by: ['status'], where: base, _count: true }),
    ]);
    return { total, page: f.page, pageSize: f.pageSize, counts: Object.fromEntries(counts.map((c) => [c.status, c._count])), items };
  }

  async get(user: AuthUser, id: string) {
    const o = await this.prisma.shippingOrder.findUnique({
      where: { id },
      include: {
        items: { orderBy: { lineNo: 'asc' }, include: { variant: { select: { seq: true, product: { select: { code: true } }, barcodes: { select: { value: true }, take: 1, orderBy: { createdAt: 'asc' } } } } } },
        statusHistory: { orderBy: { createdAt: 'asc' } },
        payments: { orderBy: { createdAt: 'asc' }, include: { method: { select: { nameAr: true, nameEn: true } }, financialAccount: { select: { name: true } } } },
        invoice: { select: { id: true, number: true, returnedTotal: true, items: { select: { quantity: true, returnedQty: true } } } },
        shippingCompany: { select: { id: true, name: true } },
        customer: { select: { id: true, code: true, name: true } },
        voucher: { select: { code: true, amount: true } },
        settlementLines: { include: { settlement: { select: { id: true, number: true, settlementDate: true } } } },
      },
    });
    if (!o) throw notFound('الأوردر');
    assertBranchAccess(user, o.branchId);
    const userIds = [...new Set([...o.statusHistory.map((h) => h.userId), ...o.payments.map((p) => p.createdById), o.createdById].filter((x): x is string => !!x))];
    const names = new Map((await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
    return {
      ...o,
      createdByName: o.createdById ? (names.get(o.createdById) ?? null) : null,
      statusHistory: o.statusHistory.map((h) => ({ ...h, userName: h.userId ? (names.get(h.userId) ?? null) : null })),
      payments: o.payments.map((p) => ({ ...p, userName: names.get(p.createdById) ?? null })),
      refundable: this.moneyHeld(o).toFixed(2),
      // After delivery the customer returns against the sales invoice (returns screen); the order shows the result.
      invoice: o.invoice
        ? { id: o.invoice.id, number: o.invoice.number, returnedTotal: o.invoice.returnedTotal.toFixed(2), returnable: o.invoice.items.some((i) => i.returnedQty < i.quantity) }
        : null,
    };
  }
}
