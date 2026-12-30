import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { dec, money as toMoney, normalizeEgyptPhone } from '@saadawy/shared';
import { z } from 'zod';
import { AuditContext, AuditService } from '../audit/audit.service';
import { assertBranchAccess } from '../auth/auth.guard';
import { AuthUser } from '../auth/auth.types';
import { AppError } from '../common/errors';
import { branchDocument } from '../common/sequences';
import { conflict, notFound } from '../common/validation';
import { ledgerCodeOf, moveMoney } from '../finance/cash';
import { ACCOUNTS, cairoDate, postJournal } from '../finance/ledger';
import { applyMovement, defaultLocation, locationOfCondition } from '../inventory/inventory.engine';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { verifyOverride } from './override';
import { SalesService, saleLineSchema, paymentLineSchema } from './sales.service';
import { requireDevice, requireOpenShift } from './shifts.service';
import { VouchersService, voucherCustomerSchema } from './vouchers.service';

type Tx = Prisma.TransactionClient;

const variantName = { nameAr: true, isDefault: true, product: { select: { nameAr: true } } } satisfies Prisma.ProductVariantSelect;
const displayName = (v: { nameAr: string | null; isDefault: boolean; product: { nameAr: string } }) => (v.isDefault || !v.nameAr ? v.product.nameAr : `${v.product.nameAr} — ${v.nameAr}`);
const D = (v: { toString(): string } | string | number) => new Prisma.Decimal(v.toString());

/** Refund as a purchase voucher instead of money (customer's choice at the counter). */
const refundVoucherSchema = z
  .object({
    expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'تاريخ غير صحيح'),
    customer: voucherCustomerSchema.optional().nullable(),
  })
  .optional()
  .nullable();

export const returnSchema = z.object({
  invoiceId: z.string().uuid(),
  lines: z
    .array(
      z.object({
        salesItemId: z.string().uuid(),
        quantity: z.number().int().positive(),
        condition: z.enum(['SELLABLE', 'DAMAGED', 'EXPIRED']).default('SELLABLE'),
      }),
    )
    .min(1, 'اختر صنفًا واحدًا على الأقل'),
  reason: z.string().trim().min(3, 'اكتب سبب المرتجع').max(300),
  /** How money is given back (default: cash from this cashier's shift). */
  refundMethodId: z.string().uuid().optional().nullable(),
  refundVoucher: refundVoucherSchema,
  /** Exchange (R12): new items taken instead; the returned value is applied to them first. */
  exchange: z
    .object({
      lines: z.array(saleLineSchema).min(1),
      payments: z.array(paymentLineSchema).max(10).default([]),
    })
    .optional()
    .nullable(),
  approvalToken: z.string().max(2000).optional().nullable(),
});

/** Return by item code when there is no invoice: valued at today's sale price, money or voucher back, no exchange. */
export const returnWithoutInvoiceSchema = z.object({
  lines: z
    .array(
      z.object({
        variantId: z.string().uuid(),
        quantity: z.number().int().positive().max(1000),
        condition: z.enum(['SELLABLE', 'DAMAGED', 'EXPIRED']).default('SELLABLE'),
      }),
    )
    .min(1, 'اختر صنفًا واحدًا على الأقل')
    .max(50),
  reason: z.string().trim().min(3, 'اكتب سبب المرتجع').max(300),
  customerName: z.string().trim().max(120).optional().nullable(),
  customerPhone: z.string().trim().max(30).optional().nullable(),
  refundMethodId: z.string().uuid().optional().nullable(),
  /** Give a purchase voucher, valid until this day, instead of money. */
  voucherExpiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'تاريخ غير صحيح').optional().nullable(),
  approvalToken: z.string().max(2000).optional().nullable(),
});

export const returnLookupSchema = z.object({ code: z.string().trim().min(1).max(60) });

/** Approvals already spent on a return without an invoice (they live 2 minutes): one approval = one such return. */
const spentApprovals = new Map<string, number>();
const claimApproval = (token: string) => {
  for (const [k, at] of spentApprovals) if (at < Date.now() - 5 * 60_000) spentApprovals.delete(k);
  if (spentApprovals.has(token)) return false;
  spentApprovals.set(token, Date.now());
  return true;
};

export const listReturnsSchema = z.object({
  /** Return number, invoice number, or customer name / phone. */
  q: z.string().trim().max(60).optional(),
  kind: z.enum(['FULL', 'PARTIAL', 'EXCHANGE', 'CANCEL', 'NO_INVOICE']).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
});

export const cancelSchema = z.object({
  reason: z.string().trim().min(3, 'اكتب سبب الإلغاء').max(300),
  refundMethodId: z.string().uuid().optional().nullable(),
  refundVoucher: refundVoucherSchema,
  approvalToken: z.string().max(2000).optional().nullable(),
});

@Injectable()
export class ReturnsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly sales: SalesService,
    private readonly settings: SettingsService,
    private readonly vouchers: VouchersService,
  ) {}

  /** Money from the refund method: cash from the open shift's box, otherwise the method's account. */
  private async refundAccount(tx: Tx, methodId: string | null | undefined, shiftCashAccountId: string) {
    if (!methodId) return { accountId: shiftCashAccountId, methodName: 'نقدي' };
    const m = await tx.paymentMethod.findUnique({ where: { id: methodId } });
    if (!m || !m.isActive) throw new AppError('VALIDATION_FAILED', 'طريقة رد المبلغ غير متاحة', HttpStatus.UNPROCESSABLE_ENTITY);
    const accountId = m.usesDeviceCashBox ? shiftCashAccountId : m.financialAccountId;
    if (!accountId) throw conflict('METHOD_NO_ACCOUNT', 'طريقة الدفع غير مربوطة بحساب');
    return { accountId, methodName: m.nameAr };
  }

  /**
   * Customer return (R12), partial, full or exchange — one transaction:
   * • sellable goods go back to stock at the cost they left with (profit reversed exactly);
   * • damaged / expired goods go to their store at zero value and the cost becomes a loss;
   * • the customer is refunded (cash from the open shift) or the value is applied to an exchange invoice;
   * • never more than was sold, never refunding more than was paid for each line.
   */
  async createInTx(tx: Tx, user: AuthUser, ctx: AuditContext, deviceId: string | undefined, idempotencyKey: string, input: z.infer<typeof returnSchema>, kindOverride?: 'FULL') {
    if (!user.permissions.has('sales.return.create') && !verifyOverride(input.approvalToken, 'sales.return.create')) {
      throw new AppError('RETURN_APPROVAL_REQUIRED', 'المرتجع يحتاج صلاحية أو موافقة مشرف', HttpStatus.FORBIDDEN);
    }
    const device = await requireDevice(tx, user, deviceId);
    const shift = await requireOpenShift(tx, device.id);
    const [locked] = await tx.$queryRaw<{ status: string; branchId: string }[]>`SELECT status, "branchId" FROM sales_invoices WHERE id = ${input.invoiceId}::uuid FOR UPDATE`;
    if (!locked) throw notFound('الفاتورة');
    if (locked.status !== 'POSTED') throw conflict('INVOICE_STATE', 'لا يمكن عمل مرتجع على هذه الفاتورة');
    assertBranchAccess(user, locked.branchId);
    const invoice = await tx.salesInvoice.findUniqueOrThrow({ where: { id: input.invoiceId }, include: { items: true, branch: true, returns: { include: { items: true } }, voucher: true } });
    // Return window (POS settings): past it, a supervisor has to approve, even for users who may process returns.
    const { returnWindowDays } = await this.settings.get('pos.rules', tx);
    if (returnWindowDays > 0 && invoice.postedAt) {
      const age = Math.round((cairoDate().getTime() - cairoDate(invoice.postedAt).getTime()) / 86_400_000);
      if (age > returnWindowDays && !verifyOverride(input.approvalToken, 'sales.return.create')) {
        throw new AppError('RETURN_WINDOW_EXPIRED', `الفاتورة عمرها ${age} يوم ومدة الاسترجاع ${returnWindowDays} يوم — مطلوب موافقة مشرف`, HttpStatus.FORBIDDEN, { age, returnWindowDays });
      }
    }
    const branch = invoice.branch;
    const sellable = await defaultLocation(tx, invoice.branchId);
    const number = (await branchDocument(tx, 'RET', branch.code)).formatted;
    const returnId = crypto.randomUUID();
    const refundedByItem = new Map<string, Prisma.Decimal>();
    for (const r of invoice.returns) for (const ri of r.items) if (ri.salesItemId) refundedByItem.set(ri.salesItemId, (refundedByItem.get(ri.salesItemId) ?? D(0)).plus(ri.refundAmount));

    let refundTotal = D(0);
    let costBack = D(0); // sellable goods back to stock
    let costLost = D(0); // damaged / expired
    const itemRows: Prisma.ReturnItemCreateManyInput[] = [];
    const byItem = new Map(invoice.items.map((i) => [i.id, i]));
    const qtyThisReturn = new Map<string, number>();
    for (const l of input.lines) qtyThisReturn.set(l.salesItemId, (qtyThisReturn.get(l.salesItemId) ?? 0) + l.quantity);
    for (const [itemId, total] of qtyThisReturn) {
      const item = byItem.get(itemId);
      if (!item) throw notFound('سطر الفاتورة');
      if (item.returnedQty + total > item.quantity) {
        throw new AppError('OVER_RETURN', `أقصى كمية يمكن إرجاعها من "${item.nameSnapshot}" هي ${item.quantity - item.returnedQty}`, HttpStatus.CONFLICT, {
          salesItemId: item.id,
          returnable: item.quantity - item.returnedQty,
        });
      }
    }

    const done = new Map<string, number>();
    for (const l of input.lines) {
      const item = byItem.get(l.salesItemId)!;
      const before = item.returnedQty + (done.get(item.id) ?? 0);
      // Refund = this line's share of what the customer actually paid; the last unit absorbs rounding.
      const already = refundedByItem.get(item.id) ?? D(0);
      const refund =
        before + l.quantity === item.quantity ? item.netTotal.minus(already) : D(toMoney(dec(item.netTotal.toString()).times(l.quantity).dividedBy(item.quantity)).toFixed(2));
      refundedByItem.set(item.id, already.plus(refund));
      done.set(item.id, (done.get(item.id) ?? 0) + l.quantity);
      const cost = D(toMoney(dec(item.unitCost.toString()).times(l.quantity)).toFixed(2));

      // The batch the item was sold from (expiry-tracked products).
      const soldFrom = await tx.inventoryMovement.findFirst({ where: { refType: 'SALES_INVOICE', refLineId: item.id, batchId: { not: null } }, select: { batchId: true } });
      if (l.condition === 'SELLABLE') {
        await applyMovement(tx, {
          variantId: item.variantId,
          locationId: sellable.id,
          type: 'SALE_RETURN',
          quantity: l.quantity,
          unitCost: item.unitCost,
          batchId: soldFrom?.batchId ?? undefined,
          batch: soldFrom?.batchId ? undefined : { batchNumber: 'RETURN' },
          refType: 'SALES_RETURN',
          refId: returnId,
          refLineId: item.id,
          reason: `${number} — ${input.reason}`,
          userId: user.id,
        });
        costBack = costBack.plus(cost);
      } else {
        const holding = await locationOfCondition(tx, invoice.branchId, l.condition === 'DAMAGED' ? 'DAMAGED' : 'EXPIRED');
        if (holding) {
          // DAMAGE / EXPIRED (not SALE_RETURN): a zero-value receipt must never touch the sellable average cost.
          await applyMovement(tx, {
            variantId: item.variantId,
            locationId: holding.id,
            type: l.condition === 'DAMAGED' ? 'DAMAGE' : 'EXPIRED',
            quantity: l.quantity,
            unitCost: '0',
            batch: { batchNumber: 'WRITE-OFF' },
            refType: 'SALES_RETURN',
            refId: returnId,
            refLineId: item.id,
            reason: `${number} — ${input.reason}`,
            userId: user.id,
          });
        }
        costLost = costLost.plus(cost);
      }
      await tx.salesItem.update({ where: { id: item.id }, data: { returnedQty: { increment: l.quantity } } });
      refundTotal = refundTotal.plus(refund);
      itemRows.push({ returnId, salesItemId: item.id, variantId: item.variantId, quantity: l.quantity, refundAmount: refund, unitCost: item.unitCost, condition: l.condition });
    }

    // Exchange: the new invoice consumes the returned value first.
    let exchangeInvoiceId: string | null = null;
    let credit = D(0);
    if (input.exchange) {
      exchangeInvoiceId = await this.sales.postSaleInTx(
        tx,
        { user, ctx, deviceId, idempotencyKey: crypto.randomUUID(), creditAmount: refundTotal, viaExchangeOf: number },
        { lines: input.exchange.lines, payments: input.exchange.payments, invoiceDiscount: null, customer: invoice.customerId ? { id: invoice.customerId } : null, approvalToken: input.approvalToken },
      );
      const ex = await tx.salesInvoice.findUniqueOrThrow({ where: { id: exchangeInvoiceId } });
      credit = ex.creditTotal;
    }
    const owed = refundTotal.minus(credit); // what the customer gets back (negative: the exchange costs more)
    // The part of the invoice a purchase voucher paid never comes back as money: it returns as a new voucher.
    const voucherPaidLeft = invoice.voucherApplied.minus(invoice.returns.reduce((s, r) => s.plus(r.voucherRefund), D(0)));
    const mustVoucher = owed.greaterThan(0) && voucherPaidLeft.greaterThan(0) ? (owed.lessThan(voucherPaidLeft) ? owed : voucherPaidLeft) : D(0);
    const voucherRefund = owed.greaterThan(0) && input.refundVoucher ? owed : mustVoucher;
    const cashRefund = owed.minus(voucherRefund);
    const refund = cashRefund.greaterThan(0) ? await this.refundAccount(tx, input.refundMethodId, shift.cashAccountId) : null;
    let voucherCode: string | null = null;
    if (voucherRefund.greaterThan(0)) {
      const today = cairoDate().toISOString().slice(0, 10);
      const keep = invoice.voucher?.expiresAt.toISOString().slice(0, 10);
      const expiresAt = input.refundVoucher?.expiresAt ?? (keep && keep >= today ? keep : today);
      const customer = input.refundVoucher?.customer ?? {
        name: invoice.customerName ?? invoice.voucher?.customerName ?? 'عميل',
        phone: invoice.customerPhone ?? invoice.voucher?.customerPhone ?? null,
      };
      const v = await this.vouchers.issueInTx(tx, { ...ctx, deviceId: device.id }, {
        source: 'RETURN',
        amount: voucherRefund,
        customer,
        expiresAt,
        returnId,
        branchId: invoice.branchId,
        userId: user.id,
        notes: `مرتجع ${number} على الفاتورة ${invoice.number}`,
      });
      voucherCode = v.code;
    }

    const lines = [
      { account: ACCOUNTS.SALES_RETURNS, debit: refundTotal },
      ...(refund ? [{ account: await ledgerCodeOf(tx, refund.accountId), credit: cashRefund }] : []),
      ...(voucherRefund.greaterThan(0) ? [{ account: ACCOUNTS.PURCHASE_VOUCHERS, credit: voucherRefund }] : []),
      ...(credit.isZero() ? [] : [{ account: ACCOUNTS.EXCHANGE_CLEARING, credit }]),
      { account: ACCOUNTS.INVENTORY, debit: costBack },
      { account: ACCOUNTS.INVENTORY_LOSSES, debit: costLost },
      { account: ACCOUNTS.COGS, credit: costBack.plus(costLost) },
    ];
    const journalEntryId = await postJournal(tx, { branchId: invoice.branchId, refType: 'SALES_RETURN', refId: returnId, memo: `${number} — ${invoice.number}`, createdById: user.id, lines });
    if (refund) {
      await moveMoney(tx, { accountId: refund.accountId, amount: cashRefund.negated(), type: 'REFUND', refType: 'SALES_RETURN', refId: returnId, journalEntryId, description: `${number} — ${invoice.number}`, userId: user.id });
    }

    const fullyReturned = invoice.items.every((i) => i.returnedQty + (qtyThisReturn.get(i.id) ?? 0) === i.quantity);
    await tx.return.create({
      data: {
        id: returnId,
        number,
        idempotencyKey,
        kind: input.exchange ? 'EXCHANGE' : kindOverride ?? (fullyReturned ? 'FULL' : 'PARTIAL'),
        invoiceId: invoice.id,
        exchangeInvoiceId,
        refundTotal,
        costReversal: costBack.plus(costLost),
        refundMethodId: refund ? input.refundMethodId ?? null : null,
        refundAccountId: refund?.accountId ?? null,
        cashRefund: cashRefund.greaterThan(0) ? cashRefund : D(0),
        exchangeCredit: credit,
        voucherRefund,
        reason: input.reason,
        createdById: user.id,
        approvedById: verifyOverride(input.approvalToken, 'sales.return.create'),
        branchId: invoice.branchId,
        shiftId: shift.id,
        deviceId: device.id,
        journalEntryId,
      },
    });
    await tx.returnItem.createMany({ data: itemRows });
    await tx.salesInvoice.update({ where: { id: invoice.id }, data: { returnedTotal: { increment: refundTotal } } });
    await this.audit.record(tx, { ...ctx, branchId: invoice.branchId, deviceId: device.id }, {
      action: input.exchange ? 'sale.exchange' : 'sale.return',
      entityType: 'Return',
      entityId: returnId,
      after: { number, invoice: invoice.number, refund: refundTotal.toFixed(2), cashRefund: cashRefund.toFixed(2), credit: credit.toFixed(2), ...(voucherCode ? { voucher: voucherCode, voucherRefund: voucherRefund.toFixed(2) } : {}), lines: input.lines },
      reason: input.reason,
    });
    return {
      id: returnId,
      number,
      refundTotal: refundTotal.toFixed(2),
      cashRefund: (cashRefund.greaterThan(0) ? cashRefund : D(0)).toFixed(2),
      voucherRefund: voucherRefund.toFixed(2),
      voucherCode,
      exchangeInvoiceId,
      customerPays: cashRefund.isNegative() ? cashRefund.abs().toFixed(2) : '0.00',
    };
  }

  async create(user: AuthUser, ctx: AuditContext, deviceId: string | undefined, idempotencyKey: string, input: z.infer<typeof returnSchema>) {
    const existing = await this.prisma.return.findUnique({ where: { idempotencyKey } });
    if (existing) return { replayed: true, id: existing.id, number: existing.number, refundTotal: existing.refundTotal.toFixed(2), cashRefund: existing.cashRefund.toFixed(2), exchangeInvoiceId: existing.exchangeInvoiceId };
    try {
      return await this.prisma.$transaction((tx) => this.createInTx(tx, user, ctx, deviceId, idempotencyKey, input), { timeout: 60_000 });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002' && String(e.meta?.target ?? '').includes('idempotencyKey')) {
        const r = await this.prisma.return.findUniqueOrThrow({ where: { idempotencyKey } });
        return { replayed: true, id: r.id, number: r.number, refundTotal: r.refundTotal.toFixed(2), cashRefund: r.cashRefund.toFixed(2), exchangeInvoiceId: r.exchangeInvoiceId };
      }
      throw e;
    }
  }

  /**
   * Return by item code without an invoice (lost receipt, or bought on the old system) — one transaction:
   * • nothing proves the sale, so a supervisor approves every one, whoever is signed in; an approval works once;
   * • valued at today's sale price, taken from the item itself and never from the request;
   * • sellable goods come back at the item's current average cost, damaged / expired ones become a loss.
   */
  async createWithoutInvoice(user: AuthUser, ctx: AuditContext, deviceId: string | undefined, idempotencyKey: string, input: z.infer<typeof returnWithoutInvoiceSchema>) {
    const replay = async () => {
      const r = await this.prisma.return.findUnique({ where: { idempotencyKey } });
      if (!r) return null;
      const voucher = await this.prisma.purchaseVoucher.findFirst({ where: { returnId: r.id }, select: { code: true } });
      return { replayed: true, id: r.id, number: r.number, refundTotal: r.refundTotal.toFixed(2), cashRefund: r.cashRefund.toFixed(2), voucherRefund: r.voucherRefund.toFixed(2), voucherCode: voucher?.code ?? null };
    };
    const existing = await replay();
    if (existing) return existing;
    const approver = verifyOverride(input.approvalToken, 'sales.return.create');
    if (!approver || !claimApproval(input.approvalToken!)) {
      throw new AppError('RETURN_APPROVAL_REQUIRED', 'المرتجع من غير فاتورة محتاج موافقة مشرف كل مرة', HttpStatus.FORBIDDEN);
    }
    try {
      return await this.prisma.$transaction((tx) => this.withoutInvoiceInTx(tx, user, ctx, deviceId, idempotencyKey, approver, input), { timeout: 60_000 });
    } catch (e) {
      spentApprovals.delete(input.approvalToken!); // nothing was recorded: the approval is still good for a retry
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002' && String(e.meta?.target ?? '').includes('idempotencyKey')) {
        const r = await replay();
        if (r) return r;
      }
      throw e;
    }
  }

  private async withoutInvoiceInTx(tx: Tx, user: AuthUser, ctx: AuditContext, deviceId: string | undefined, idempotencyKey: string, approver: string, input: z.infer<typeof returnWithoutInvoiceSchema>) {
    const device = await requireDevice(tx, user, deviceId);
    const shift = await requireOpenShift(tx, device.id);
    const branch = await tx.branch.findUniqueOrThrow({ where: { id: device.branchId } });
    const sellable = await defaultLocation(tx, branch.id);
    const variants = new Map(
      (
        await tx.productVariant.findMany({
          where: { id: { in: input.lines.map((l) => l.variantId) } },
          select: { ...variantName, id: true, salePrice: true, avgCost: true, product: { select: { nameAr: true, salePrice: true } } },
        })
      ).map((v) => [v.id, v]),
    );
    const number = (await branchDocument(tx, 'RET', branch.code)).formatted;
    const returnId = crypto.randomUUID();
    let refundTotal = D(0);
    let costBack = D(0);
    let costLost = D(0);
    const itemRows: Prisma.ReturnItemCreateManyInput[] = [];
    // Same order for every request, so two tills returning the same items cannot deadlock.
    for (const l of [...input.lines].sort((a, b) => a.variantId.localeCompare(b.variantId))) {
      const v = variants.get(l.variantId);
      if (!v) throw notFound('الصنف');
      const price = v.salePrice ?? v.product.salePrice;
      if (!price.greaterThan(0)) throw conflict('NO_PRICE', `"${displayName(v)}" مالوش سعر بيع`);
      // Stock without a cost would later sell as pure profit, and would block loading its real opening stock.
      if (v.avgCost.isZero()) throw conflict('NO_COST', `"${displayName(v)}" لسه مالوش سعر شراء على السيستم، فمينفعش يرجع المخزون`);
      const id = crypto.randomUUID();
      const refund = D(toMoney(dec(price.toString()).times(l.quantity)).toFixed(2));
      const cost = D(toMoney(dec(v.avgCost.toString()).times(l.quantity)).toFixed(2));
      const base = { variantId: v.id, quantity: l.quantity, refType: 'SALES_RETURN', refId: returnId, refLineId: id, reason: `${number} — ${input.reason}`, userId: user.id };
      if (l.condition === 'SELLABLE') {
        await applyMovement(tx, { ...base, locationId: sellable.id, type: 'SALE_RETURN', unitCost: v.avgCost, batch: { batchNumber: 'RETURN' } });
        costBack = costBack.plus(cost);
      } else {
        const holding = await locationOfCondition(tx, branch.id, l.condition);
        if (holding) await applyMovement(tx, { ...base, locationId: holding.id, type: l.condition === 'DAMAGED' ? 'DAMAGE' : 'EXPIRED', unitCost: '0', batch: { batchNumber: 'WRITE-OFF' } });
        costLost = costLost.plus(cost);
      }
      refundTotal = refundTotal.plus(refund);
      itemRows.push({ id, returnId, salesItemId: null, variantId: v.id, quantity: l.quantity, refundAmount: refund, unitCost: v.avgCost, condition: l.condition });
    }

    const customerName = input.customerName || null;
    const customerPhone = input.customerPhone ? (normalizeEgyptPhone(input.customerPhone) ?? input.customerPhone) : null;
    const asVoucher = !!input.voucherExpiresAt;
    const refund = asVoucher ? null : await this.refundAccount(tx, input.refundMethodId, shift.cashAccountId);
    const memo = `${number} — من غير فاتورة`;
    const journalEntryId = await postJournal(tx, {
      branchId: branch.id,
      refType: 'SALES_RETURN',
      refId: returnId,
      memo,
      createdById: user.id,
      lines: [
        { account: ACCOUNTS.SALES_RETURNS, debit: refundTotal },
        refund ? { account: await ledgerCodeOf(tx, refund.accountId), credit: refundTotal } : { account: ACCOUNTS.PURCHASE_VOUCHERS, credit: refundTotal },
        { account: ACCOUNTS.INVENTORY, debit: costBack },
        { account: ACCOUNTS.INVENTORY_LOSSES, debit: costLost },
        { account: ACCOUNTS.COGS, credit: costBack.plus(costLost) },
      ],
    });
    if (refund) {
      await moveMoney(tx, { accountId: refund.accountId, amount: refundTotal.negated(), type: 'REFUND', refType: 'SALES_RETURN', refId: returnId, journalEntryId, description: memo, userId: user.id });
    }
    await tx.return.create({
      data: {
        id: returnId,
        number,
        idempotencyKey,
        kind: 'PARTIAL', // shown as "without invoice" wherever invoiceId is null
        invoiceId: null,
        refundTotal,
        costReversal: costBack.plus(costLost),
        refundMethodId: refund ? (input.refundMethodId ?? null) : null,
        refundAccountId: refund?.accountId ?? null,
        cashRefund: refund ? refundTotal : D(0),
        voucherRefund: refund ? D(0) : refundTotal,
        reason: input.reason,
        customerName,
        customerPhone,
        createdById: user.id,
        approvedById: approver,
        branchId: branch.id,
        shiftId: shift.id,
        deviceId: device.id,
        journalEntryId,
      },
    });
    await tx.returnItem.createMany({ data: itemRows });
    const voucher = asVoucher
      ? await this.vouchers.issueInTx(tx, { ...ctx, deviceId: device.id }, {
          source: 'RETURN',
          amount: refundTotal,
          customer: { name: customerName ?? 'عميل', phone: customerPhone },
          expiresAt: input.voucherExpiresAt!,
          returnId,
          branchId: branch.id,
          userId: user.id,
          notes: `مرتجع ${number} من غير فاتورة`,
        })
      : null;
    await this.audit.record(tx, { ...ctx, branchId: branch.id, deviceId: device.id }, {
      action: 'sale.return_without_invoice',
      entityType: 'Return',
      entityId: returnId,
      after: { number, refund: refundTotal.toFixed(2), approvedBy: approver, customerName, customerPhone, ...(voucher ? { voucher: voucher.code } : {}), lines: input.lines },
      reason: input.reason,
    });
    return {
      id: returnId,
      number,
      refundTotal: refundTotal.toFixed(2),
      cashRefund: (refund ? refundTotal : D(0)).toFixed(2),
      voucherRefund: (refund ? D(0) : refundTotal).toFixed(2),
      voucherCode: voucher?.code ?? null,
    };
  }

  /** What a scanned barcode or typed item number can be returned from: the item (all its colours for a number) and its invoices, newest first. */
  async byItem(user: AuthUser, f: z.infer<typeof returnLookupSchema>) {
    const select = { ...variantName, id: true, salePrice: true, avgCost: true, status: true, product: { select: { id: true, code: true, nameAr: true, nameEn: true, salePrice: true } }, nameEn: true } satisfies Prisma.ProductVariantSelect;
    const barcode = await this.prisma.productBarcode.findUnique({ where: { value: f.code }, select: { variant: { select } } });
    const variants = barcode
      ? [barcode.variant]
      : /^\d{1,9}$/.test(f.code)
        ? await this.prisma.productVariant.findMany({ where: { product: { code: Number(f.code) } }, orderBy: { seq: 'asc' }, select })
        : [];
    if (!variants.length) return { items: [], sales: [], moreSales: false };
    const LIMIT = 50;
    const branches = user.isSuperAdmin ? Prisma.empty : Prisma.sql`AND i."branchId" = ANY(${user.branches.map((b) => b.id)}::uuid[])`;
    const sales = await this.prisma.$queryRaw<
      { invoiceId: string; number: string; postedAt: Date; customerName: string | null; customerPhone: string | null; variantId: string; name: string; sold: number; returnable: number; unitPaid: Prisma.Decimal }[]
    >`
      SELECT i.id AS "invoiceId", i.number, i."postedAt", i."customerName", i."customerPhone", it."variantId", it."nameSnapshot" AS name,
        it.quantity AS sold, it.quantity - it."returnedQty" AS returnable, ROUND(it."netTotal" / it.quantity, 2) AS "unitPaid"
      FROM sales_items it JOIN sales_invoices i ON i.id = it."invoiceId"
      WHERE it."variantId" = ANY(${variants.map((v) => v.id)}::uuid[]) AND i.status = 'POSTED' AND it."returnedQty" < it.quantity ${branches}
      ORDER BY i."postedAt" DESC, it."lineNo" LIMIT ${LIMIT + 1}`;
    return {
      items: variants.map((v) => ({
        variantId: v.id,
        code: v.product.code,
        name: displayName(v),
        price: (v.salePrice ?? v.product.salePrice).toFixed(2),
      })),
      sales: sales.slice(0, LIMIT).map((s) => ({ ...s, unitPaid: s.unitPaid.toFixed(2) })),
      moreSales: sales.length > LIMIT,
    };
  }

  /**
   * Cancelling a posted invoice (R11) = a documented full return of whatever is still not returned + status
   * CANCELLED. The original invoice is never edited or deleted.
   */
  async cancelInvoice(user: AuthUser, ctx: AuditContext, deviceId: string | undefined, invoiceId: string, input: z.infer<typeof cancelSchema>) {
    const approver = verifyOverride(input.approvalToken, 'sales.invoice.cancel');
    if (!user.permissions.has('sales.invoice.cancel') && !approver) throw new AppError('CANCEL_APPROVAL_REQUIRED', 'إلغاء الفاتورة يحتاج صلاحية أو موافقة مشرف', HttpStatus.FORBIDDEN);
    return this.prisma.$transaction(
      async (tx) => {
        const inv = await tx.salesInvoice.findUnique({ where: { id: invoiceId }, include: { items: true } });
        if (!inv) throw notFound('الفاتورة');
        if (inv.status !== 'POSTED') throw conflict('INVOICE_STATE', 'الفاتورة ملغاة بالفعل');
        const remaining = inv.items.filter((i) => i.returnedQty < i.quantity);
        let ret: { number: string } | null = null;
        if (remaining.length) {
          // Cancelling needs the cancel right, not the return right: pass the return check explicitly.
          const asCanceller = { ...user, permissions: new Set([...user.permissions, 'sales.return.create' as const]) };
          ret = await this.createInTx(
            tx,
            asCanceller,
            ctx,
            deviceId,
            crypto.randomUUID(),
            { invoiceId, lines: remaining.map((i) => ({ salesItemId: i.id, quantity: i.quantity - i.returnedQty, condition: 'SELLABLE' as const })), reason: `إلغاء: ${input.reason}`, refundMethodId: input.refundMethodId ?? null, refundVoucher: input.refundVoucher ?? null },
            'FULL',
          );
        }
        await tx.salesInvoice.update({ where: { id: invoiceId }, data: { status: 'CANCELLED', cancelledAt: new Date(), cancelReason: input.reason } });
        await this.audit.record(tx, ctx, { action: 'sale.cancel', entityType: 'SalesInvoice', entityId: invoiceId, after: { invoice: inv.number, return: ret?.number ?? null, approvedBy: approver }, reason: input.reason });
        return { ok: true, returnNumber: ret?.number ?? null };
      },
      { timeout: 60_000 },
    );
  }

  async get(user: AuthUser, id: string) {
    const r = await this.prisma.return.findUnique({ where: { id }, include: { items: { include: { salesItem: { select: { nameSnapshot: true, unitPrice: true } }, variant: { select: variantName } } }, invoice: { select: { id: true, number: true, customerName: true, branchId: true } } } });
    if (!r) throw notFound('المرتجع');
    assertBranchAccess(user, (r.invoice?.branchId ?? r.branchId)!);
    return r;
  }

  /**
   * Every return, newest first. A cancelled invoice shows as kind CANCEL (its return is the full reversal made by the
   * cancellation), so the screen can tell "the customer brought it back" from "the invoice was voided".
   */
  async list(user: AuthUser, f: z.infer<typeof listReturnsSchema>) {
    const q = f.q;
    const phone = q ? normalizeEgyptPhone(q) : null;
    const branches = user.isSuperAdmin ? null : { in: user.branches.map((b) => b.id) };
    const ofKind: Prisma.ReturnWhereInput =
      f.kind === 'CANCEL'
        ? { kind: 'FULL', invoice: { status: 'CANCELLED' } }
        : f.kind === 'FULL'
          ? { kind: 'FULL', invoice: { status: { not: 'CANCELLED' } } }
          : f.kind === 'NO_INVOICE'
            ? { invoiceId: null }
            : f.kind
              ? { kind: f.kind, invoiceId: { not: null } }
              : {};
    const where: Prisma.ReturnWhereInput = {
      status: 'POSTED',
      AND: [ofKind, branches ? { OR: [{ invoice: { branchId: branches } }, { invoiceId: null, branchId: branches }] } : {}],
      ...(q
        ? {
            OR: [
              { number: { contains: q, mode: 'insensitive' } },
              { invoice: { number: { contains: q, mode: 'insensitive' } } },
              { invoice: { customerName: { contains: q, mode: 'insensitive' } } },
              { customerName: { contains: q, mode: 'insensitive' } },
              ...(phone ? [{ invoice: { customerPhone: phone } }, { customerPhone: phone }] : []),
            ],
          }
        : {}),
      ...(f.from || f.to ? { createdAt: { ...(f.from ? { gte: f.from } : {}), ...(f.to ? { lt: new Date(f.to.getTime() + 86_400_000) } : {}) } } : {}),
    };
    const [total, rows, sums] = await Promise.all([
      this.prisma.return.count({ where }),
      this.prisma.return.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (f.page - 1) * f.pageSize,
        take: f.pageSize,
        include: {
          invoice: { select: { id: true, number: true, status: true, customerName: true, customerPhone: true } },
          items: { select: { quantity: true, salesItem: { select: { nameSnapshot: true } }, variant: { select: variantName } } },
        },
      }),
      this.prisma.return.aggregate({ where, _sum: { refundTotal: true, cashRefund: true } }),
    ]);
    const [users, methods] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.createdById))] } }, select: { id: true, displayName: true } }),
      this.prisma.paymentMethod.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.refundMethodId).filter((x): x is string => !!x))] } }, select: { id: true, nameAr: true, nameEn: true } }),
    ]);
    const userName = new Map(users.map((u) => [u.id, u.displayName]));
    const method = new Map(methods.map((m) => [m.id, m]));
    return {
      total,
      page: f.page,
      pageSize: f.pageSize,
      totals: { refund: (sums._sum.refundTotal ?? D(0)).toFixed(2), cash: (sums._sum.cashRefund ?? D(0)).toFixed(2) },
      items: rows.map((r) => ({
        id: r.id,
        number: r.number,
        createdAt: r.createdAt,
        kind: !r.invoice ? 'NO_INVOICE' : r.kind === 'FULL' && r.invoice.status === 'CANCELLED' ? 'CANCEL' : r.kind,
        reason: r.reason,
        refundTotal: r.refundTotal.toFixed(2),
        cashRefund: r.cashRefund.toFixed(2),
        exchangeCredit: r.exchangeCredit.toFixed(2),
        refundMethod: r.refundMethodId ? (method.get(r.refundMethodId) ?? null) : null,
        invoice: r.invoice ? { id: r.invoice.id, number: r.invoice.number } : null,
        customerName: r.invoice ? r.invoice.customerName : r.customerName,
        customerPhone: r.invoice ? r.invoice.customerPhone : r.customerPhone,
        pieces: r.items.reduce((a, i) => a + i.quantity, 0),
        itemNames: r.items.map((i) => i.salesItem?.nameSnapshot ?? displayName(i.variant)),
        createdByName: userName.get(r.createdById) ?? null,
      })),
    };
  }
}
