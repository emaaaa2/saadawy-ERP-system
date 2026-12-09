import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { allocateProportionally, cost as toCost, dec, money as toMoney, sum } from '@saadawy/shared';
import { z } from 'zod';
import { AuditContext, AuditService } from '../audit/audit.service';
import { assertBranchAccess } from '../auth/auth.guard';
import { AuthUser } from '../auth/auth.types';
import { AppError } from '../common/errors';
import { branchDocument } from '../common/sequences';
import { conflict, notFound } from '../common/validation';
import { ACCOUNTS, postJournal } from '../finance/ledger';
import { applyMovement, defaultLocation } from '../inventory/inventory.engine';
import { PrismaService } from '../prisma/prisma.service';
import { listPurchasesSchema, purchaseReturnSchema, purchaseSchema, receiveSchema, updatePurchaseSchema } from './purchasing.schemas';

type Tx = Prisma.TransactionClient;
const D = (v: string | number | Prisma.Decimal | { toFixed: (n: number) => string }) =>
  new Prisma.Decimal(typeof v === 'object' && 'toFixed' in v && !(v instanceof Prisma.Decimal) ? v.toFixed(4) : v.toString());

/**
 * Landed cost (R15, D11): each line's value = qty × unit cost − line discount − its share of the invoice discount
 * + its share of extra costs (shares proportional to line value, rounded so the lines add up to the invoice exactly).
 */
export function computeLanded(input: { items: { quantity: number; unitCost: string; discount: string }[]; invoiceDiscount: string; extraCosts: string }) {
  const nets = input.items.map((i, n) => {
    const gross = toMoney(dec(i.unitCost).times(i.quantity));
    const discount = toMoney(i.discount);
    if (discount.greaterThan(gross)) throw new AppError('VALIDATION_FAILED', `خصم السطر ${n + 1} أكبر من قيمته`, HttpStatus.UNPROCESSABLE_ENTITY);
    return { key: n, gross, discount, net: gross.minus(discount) };
  });
  const subtotal = sum(nets.map((l) => l.gross));
  const lineDiscounts = sum(nets.map((l) => l.discount));
  const afterLines = sum(nets.map((l) => l.net));
  const invDiscount = toMoney(input.invoiceDiscount);
  if (invDiscount.greaterThan(afterLines)) throw new AppError('VALIDATION_FAILED', 'خصم الفاتورة أكبر من قيمتها', HttpStatus.UNPROCESSABLE_ENTITY);
  const extra = toMoney(input.extraCosts);
  const dShares = allocateProportionally(nets.map((l) => ({ key: l.key, amount: l.net })), invDiscount);
  const afterDisc = nets.map((l, n) => l.net.minus(dShares[n]!.allocated));
  // Extra costs are spread over the post-discount value; if everything is free, spread evenly by quantity.
  const base = sum(afterDisc).isZero() ? input.items.map((i) => dec(i.quantity)) : afterDisc;
  const eShares = extra.isZero() ? base.map(() => dec(0)) : allocateProportionally(base.map((b, n) => ({ key: n, amount: b })), extra).map((s) => s.allocated);
  const lines = nets.map((l, n) => {
    const landedTotal = afterDisc[n]!.plus(eShares[n]!);
    return {
      lineDiscount: l.discount,
      allocatedDiscount: dShares[n]!.allocated,
      allocatedExtra: eShares[n]!,
      landedTotal,
      landedUnitCost: toCost(landedTotal.dividedBy(input.items[n]!.quantity)),
    };
  });
  return {
    subtotal,
    discountTotal: lineDiscounts.plus(invDiscount),
    extraCosts: extra,
    grandTotal: sum(lines.map((l) => l.landedTotal)),
    lines,
  };
}

/** Value of q units of a line, with the last unit absorbing rounding so the line total is exact. */
function portionValue(landedTotal: Prisma.Decimal, quantity: number, alreadyQty: number, alreadyValue: Prisma.Decimal, q: number) {
  if (alreadyQty + q === quantity) return landedTotal.minus(alreadyValue);
  return D(toMoney(dec(landedTotal.toString()).times(q).dividedBy(quantity)).toFixed(2));
}

const purchaseInclude = {
  supplier: { select: { id: true, code: true, name: true, paymentTermsDays: true } },
  items: {
    orderBy: { lineNo: 'asc' },
    include: {
      variant: {
        select: {
          id: true,
          nameAr: true,
          isDefault: true,
          attributes: true,
          barcodes: { where: { kind: 'INTERNAL' }, select: { value: true } },
          product: { select: { id: true, code: true, nameAr: true, nameEn: true, tracksExpiry: true } },
        },
      },
    },
  },
  receipts: { orderBy: { receivedAt: 'desc' } },
  returns: { orderBy: { createdAt: 'desc' } },
  payments: { orderBy: { paidAt: 'desc' }, include: { account: { select: { name: true } } } },
} satisfies Prisma.PurchaseInvoiceInclude;

@Injectable()
export class PurchasesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  private outstanding(p: { grandTotal: Prisma.Decimal; receivedTotal: Prisma.Decimal; returnedTotal: Prisma.Decimal; paidTotal: Prisma.Decimal }) {
    return {
      // Owed right now for goods actually received.
      payableNow: p.receivedTotal.minus(p.returnedTotal).minus(p.paidTotal).toFixed(2),
      // Left to pay on the whole invoice once everything is received.
      remaining: p.grandTotal.minus(p.returnedTotal).minus(p.paidTotal).toFixed(2),
    };
  }

  async get(id: string) {
    const p = await this.prisma.purchaseInvoice.findUnique({ where: { id }, include: purchaseInclude });
    if (!p) throw notFound('فاتورة الشراء');
    return { ...p, ...this.outstanding(p) };
  }

  async list(f: z.infer<typeof listPurchasesSchema>) {
    const where: Prisma.PurchaseInvoiceWhereInput = {
      ...(f.supplierId ? { supplierId: f.supplierId } : {}),
      ...(f.status ? { status: f.status } : {}),
      ...(f.q ? { OR: [{ number: { contains: f.q, mode: 'insensitive' } }, { supplierInvoiceNo: { contains: f.q, mode: 'insensitive' } }] } : {}),
      ...(f.from || f.to ? { purchaseDate: { ...(f.from ? { gte: f.from } : {}), ...(f.to ? { lte: f.to } : {}) } } : {}),
    };
    if (f.due) {
      const ids = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM purchase_invoices
        WHERE status <> 'CANCELLED' AND "grandTotal" - "returnedTotal" - "paidTotal" > 0
          ${f.due === 'OVERDUE' ? Prisma.sql`AND "dueDate" < CURRENT_DATE` : Prisma.empty}`;
      where.id = { in: ids.map((i) => i.id) };
    }
    const [total, rows] = await Promise.all([
      this.prisma.purchaseInvoice.count({ where }),
      this.prisma.purchaseInvoice.findMany({
        where,
        orderBy: [{ purchaseDate: 'desc' }, { createdAt: 'desc' }],
        skip: (f.page - 1) * f.pageSize,
        take: f.pageSize,
        include: { supplier: { select: { id: true, code: true, name: true } }, _count: { select: { items: true } } },
      }),
    ]);
    return { total, page: f.page, pageSize: f.pageSize, items: rows.map((p) => ({ ...p, ...this.outstanding(p) })) };
  }

  private async validateItems(tx: Tx, items: z.infer<typeof purchaseSchema>['items']) {
    const variants = await tx.productVariant.findMany({
      where: { id: { in: items.map((i) => i.variantId) } },
      include: { product: { select: { status: true, tracksExpiry: true, code: true } } },
    });
    const byId = new Map(variants.map((v) => [v.id, v]));
    for (const [n, i] of items.entries()) {
      const v = byId.get(i.variantId);
      if (!v || v.status === 'ARCHIVED' || v.product.status === 'ARCHIVED') {
        throw new AppError('VALIDATION_FAILED', `الصنف في السطر ${n + 1} غير متاح`, HttpStatus.UNPROCESSABLE_ENTITY, { fields: { [`items.${n}.variantId`]: 'غير متاح' } });
      }
    }
    return byId;
  }

  private async writeDraft(tx: Tx, purchaseId: string, input: z.infer<typeof purchaseSchema>) {
    const calc = computeLanded({ items: input.items, invoiceDiscount: input.invoiceDiscount, extraCosts: input.extraCosts });
    await tx.purchaseItem.deleteMany({ where: { purchaseId } });
    await tx.purchaseItem.createMany({
      data: input.items.map((i, n) => ({
        purchaseId,
        lineNo: n + 1,
        variantId: i.variantId,
        quantity: i.quantity,
        unitCost: D(toCost(i.unitCost).toFixed(4)),
        discount: D(toMoney(i.discount).toFixed(2)),
        batchNumber: i.batchNumber,
        expiryDate: i.expiryDate ?? null,
        productionDate: i.productionDate ?? null,
      })),
    });
    return calc;
  }

  async create(user: AuthUser, ctx: AuditContext, input: z.infer<typeof purchaseSchema>) {
    const id = await this.prisma.$transaction(async (tx) => {
      const supplier = await tx.supplier.findUnique({ where: { id: input.supplierId } });
      if (!supplier || supplier.status === 'ARCHIVED') throw notFound('المورد');
      await this.validateItems(tx, input.items);
      const location = await defaultLocation(tx, user.isSuperAdmin ? undefined : user.branches[0]?.id);
      assertBranchAccess(user, location.branchId);
      const number = (await branchDocument(tx, 'PUR', location.branch.code)).formatted;
      const calc = computeLanded({ items: input.items, invoiceDiscount: input.invoiceDiscount, extraCosts: input.extraCosts });
      const dueDate =
        input.dueDate ?? (supplier.paymentTermsDays ? new Date(input.purchaseDate.getTime() + supplier.paymentTermsDays * 86_400_000) : null);
      const p = await tx.purchaseInvoice.create({
        data: {
          number,
          branchId: location.branchId,
          supplierId: supplier.id,
          supplierInvoiceNo: input.supplierInvoiceNo,
          purchaseDate: input.purchaseDate,
          dueDate,
          subtotal: D(calc.subtotal.toFixed(2)),
          discountTotal: D(calc.discountTotal.toFixed(2)),
          extraCosts: D(calc.extraCosts.toFixed(2)),
          grandTotal: D(calc.grandTotal.toFixed(2)),
          notes: input.notes,
          createdById: user.id,
        },
      });
      await this.writeDraft(tx, p.id, input);
      await this.audit.record(tx, { ...ctx, branchId: location.branchId }, {
        action: 'purchase.create',
        entityType: 'PurchaseInvoice',
        entityId: p.id,
        after: { number, supplier: supplier.name, grandTotal: calc.grandTotal.toFixed(2), items: input.items.length },
      });
      return p.id;
    });
    return this.get(id);
  }

  async update(user: AuthUser, ctx: AuditContext, id: string, input: z.infer<typeof updatePurchaseSchema>) {
    await this.prisma.$transaction(async (tx) => {
      const p = await tx.purchaseInvoice.findUnique({ where: { id } });
      if (!p) throw notFound('فاتورة الشراء');
      assertBranchAccess(user, p.branchId);
      if (p.status !== 'DRAFT') throw conflict('PURCHASE_LOCKED', 'لا يمكن تعديل فاتورة بعد اعتمادها؛ استخدم المرتجع');
      const supplier = await tx.supplier.findUnique({ where: { id: input.supplierId } });
      if (!supplier) throw notFound('المورد');
      await this.validateItems(tx, input.items);
      const calc = computeLanded({ items: input.items, invoiceDiscount: input.invoiceDiscount, extraCosts: input.extraCosts });
      const res = await tx.purchaseInvoice.updateMany({
        where: { id, version: input.version },
        data: {
          supplierId: input.supplierId,
          supplierInvoiceNo: input.supplierInvoiceNo,
          purchaseDate: input.purchaseDate,
          dueDate: input.dueDate ?? null,
          subtotal: D(calc.subtotal.toFixed(2)),
          discountTotal: D(calc.discountTotal.toFixed(2)),
          extraCosts: D(calc.extraCosts.toFixed(2)),
          grandTotal: D(calc.grandTotal.toFixed(2)),
          notes: input.notes,
          version: { increment: 1 },
        },
      });
      if (res.count !== 1) throw conflict('VERSION_MISMATCH', 'تم تعديل الفاتورة من مستخدم آخر، أعد التحميل');
      if (p.paidTotal.greaterThan(calc.grandTotal)) throw conflict('OVERPAYMENT', 'المدفوع على الفاتورة أكبر من إجماليها الجديد');
      await this.writeDraft(tx, id, input);
      await this.audit.record(tx, ctx, { action: 'purchase.update', entityType: 'PurchaseInvoice', entityId: id, after: { grandTotal: calc.grandTotal.toFixed(2) } });
    });
    return this.get(id);
  }

  /** Locks lines and fixes landed costs. Called explicitly or automatically by the first receipt. */
  private async confirmInTx(tx: Tx, id: string) {
    const p = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { lineNo: 'asc' } } } });
    if (p.status !== 'DRAFT') return p;
    const discountLines = p.items.map((i) => i.discount);
    const invoiceDiscount = p.discountTotal.minus(discountLines.reduce((a, b) => a.plus(b), D(0)));
    const calc = computeLanded({
      items: p.items.map((i) => ({ quantity: i.quantity, unitCost: i.unitCost.toString(), discount: i.discount.toString() })),
      invoiceDiscount: invoiceDiscount.toString(),
      extraCosts: p.extraCosts.toString(),
    });
    for (const [n, i] of p.items.entries()) {
      const l = calc.lines[n]!;
      await tx.purchaseItem.update({
        where: { id: i.id },
        data: {
          allocatedDiscount: D(l.allocatedDiscount.toFixed(2)),
          allocatedExtra: D(l.allocatedExtra.toFixed(2)),
          landedTotal: D(l.landedTotal.toFixed(2)),
          landedUnitCost: D(l.landedUnitCost.toFixed(4)),
        },
      });
    }
    return tx.purchaseInvoice.update({
      where: { id },
      data: { status: 'ORDERED', postedAt: new Date(), grandTotal: D(calc.grandTotal.toFixed(2)), version: { increment: 1 } },
      include: { items: { orderBy: { lineNo: 'asc' } } },
    });
  }

  async confirm(user: AuthUser, ctx: AuditContext, id: string) {
    await this.prisma.$transaction(async (tx) => {
      const p = await tx.purchaseInvoice.findUnique({ where: { id } });
      if (!p) throw notFound('فاتورة الشراء');
      assertBranchAccess(user, p.branchId);
      if (p.status !== 'DRAFT') throw conflict('PURCHASE_STATE', 'الفاتورة معتمدة بالفعل');
      await this.confirmInTx(tx, id);
      await this.audit.record(tx, ctx, { action: 'purchase.confirm', entityType: 'PurchaseInvoice', entityId: id });
    });
    return this.get(id);
  }

  /**
   * Receiving goods (R15): stock in at landed cost (updates the moving average), supplier credited for the value
   * received — all in one transaction. Partial receipts allowed; over-receiving is refused.
   */
  async receive(user: AuthUser, ctx: AuditContext, id: string, input: z.infer<typeof receiveSchema>) {
    await this.prisma.$transaction(
      async (tx) => {
        const [locked] = await tx.$queryRaw<{ status: string; branchId: string }[]>`
          SELECT status, "branchId" FROM purchase_invoices WHERE id = ${id}::uuid FOR UPDATE`;
        if (!locked) throw notFound('فاتورة الشراء');
        assertBranchAccess(user, locked.branchId);
        if (!['DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED'].includes(locked.status)) throw conflict('PURCHASE_STATE', 'لا يوجد ما يمكن استلامه في هذه الفاتورة');
        const p = await this.confirmInTx(tx, id);
        const supplier = await tx.supplier.findUniqueOrThrow({ where: { id: p.supplierId } });
        const location = await defaultLocation(tx, p.branchId);
        const items = new Map(p.items.map((i) => [i.id, i]));

        const wanted =
          input.lines ??
          p.items.filter((i) => i.receivedQty < i.quantity).map((i) => ({ itemId: i.id, quantity: i.quantity - i.receivedQty, batchNumber: null, expiryDate: null }));
        if (wanted.length === 0) throw conflict('NOTHING_TO_RECEIVE', 'تم استلام كل الكميات بالفعل');

        const receiptId = crypto.randomUUID();
        let total = D(0);
        const lines: { itemId: string; quantity: number; value: string }[] = [];
        for (const w of wanted) {
          const item = items.get(w.itemId);
          if (!item) throw notFound('سطر الفاتورة');
          if (item.receivedQty + w.quantity > item.quantity) {
            throw new AppError('OVER_RECEIPT', `الكمية المستلمة أكبر من المطلوبة (المتبقي ${item.quantity - item.receivedQty})`, HttpStatus.CONFLICT, {
              itemId: item.id,
              remaining: item.quantity - item.receivedQty,
            });
          }
          const value = portionValue(item.landedTotal!, item.quantity, item.receivedQty, item.receivedValue, w.quantity);
          const batchNumber = w.batchNumber ?? item.batchNumber;
          const expiryDate = w.expiryDate ?? item.expiryDate;
          await applyMovement(tx, {
            variantId: item.variantId,
            locationId: location.id,
            type: 'PURCHASE_RECEIPT',
            quantity: w.quantity,
            unitCost: D(toCost(dec(value.toString()).dividedBy(w.quantity)).toFixed(4)),
            batch: batchNumber ? { batchNumber, expiryDate: expiryDate ?? null, productionDate: item.productionDate ?? null } : undefined,
            refType: 'PURCHASE_RECEIPT',
            refId: receiptId,
            refLineId: item.id,
            reason: `${p.number} — ${supplier.name}`,
            userId: user.id,
          });
          // Keep the map current: the same line may appear twice in one request.
          const updated = await tx.purchaseItem.update({
            where: { id: item.id },
            data: { receivedQty: { increment: w.quantity }, receivedValue: { increment: value } },
          });
          items.set(item.id, updated);
          total = total.plus(value);
          lines.push({ itemId: item.id, quantity: w.quantity, value: value.toFixed(2) });
        }

        const journalEntryId = await postJournal(tx, {
          branchId: p.branchId,
          refType: 'PURCHASE_RECEIPT',
          refId: receiptId,
          memo: `استلام ${p.number} — ${supplier.name}`,
          createdById: user.id,
          lines: [
            { account: ACCOUNTS.INVENTORY, debit: total },
            { account: ACCOUNTS.SUPPLIERS, credit: total, supplierId: supplier.id },
          ],
        });
        await tx.purchaseReceipt.create({
          data: { id: receiptId, purchaseId: id, receivedById: user.id, lines, totalValue: total, journalEntryId, notes: input.notes },
        });
        const fresh = await tx.purchaseItem.findMany({ where: { purchaseId: id } });
        const all = fresh.every((i) => i.receivedQty === i.quantity);
        await tx.purchaseInvoice.update({
          where: { id },
          data: { receivedTotal: { increment: total }, status: all ? 'RECEIVED' : 'PARTIALLY_RECEIVED', version: { increment: 1 } },
        });
        await this.audit.record(tx, { ...ctx, branchId: p.branchId }, {
          action: 'purchase.receive',
          entityType: 'PurchaseInvoice',
          entityId: id,
          after: { number: p.number, value: total.toFixed(2), lines },
        });
      },
      { timeout: 60_000 },
    );
    return this.get(id);
  }

  /**
   * Purchase return (R15): goods leave at the current average cost (so stock valuation stays exact), the supplier
   * is debited at the original landed cost, and the small difference goes to the purchase-variance account.
   */
  async returnGoods(user: AuthUser, ctx: AuditContext, id: string, input: z.infer<typeof purchaseReturnSchema>) {
    const result = await this.prisma.$transaction(
      async (tx) => {
        const [locked] = await tx.$queryRaw<{ status: string; branchId: string }[]>`
          SELECT status, "branchId" FROM purchase_invoices WHERE id = ${id}::uuid FOR UPDATE`;
        if (!locked) throw notFound('فاتورة الشراء');
        assertBranchAccess(user, locked.branchId);
        const p = await tx.purchaseInvoice.findUniqueOrThrow({ where: { id }, include: { items: true, branch: true, supplier: true } });
        const location = await defaultLocation(tx, p.branchId);
        const items = new Map(p.items.map((i) => [i.id, i]));
        const number = (await branchDocument(tx, 'PRT', p.branch.code)).formatted;
        const returnId = crypto.randomUUID();
        let supplierValue = D(0);
        let stockValue = D(0);
        const lines: { itemId: string; variantId: string; quantity: number; value: string; stockCost: string }[] = [];
        for (const l of input.lines) {
          const item = items.get(l.itemId);
          if (!item) throw notFound('سطر الفاتورة');
          const returnable = item.receivedQty - item.returnedQty;
          if (l.quantity > returnable) {
            throw new AppError('OVER_RETURN', `أقصى كمية يمكن إرجاعها ${returnable}`, HttpStatus.CONFLICT, { itemId: item.id, returnable });
          }
          // Prefer the batch that came with this invoice line.
          const batch = item.batchNumber
            ? await tx.batch.findFirst({ where: { variantId: item.variantId, batchNumber: item.batchNumber, balances: { some: { locationId: location.id, onHand: { gte: l.quantity } } } } })
            : null;
          const mv = await applyMovement(tx, {
            variantId: item.variantId,
            locationId: location.id,
            type: 'PURCHASE_RETURN',
            quantity: -l.quantity,
            batchId: batch?.id,
            includeExpired: true,
            refType: 'PURCHASE_RETURN',
            refId: returnId,
            refLineId: item.id,
            reason: `${number} — ${input.reason}`,
            userId: user.id,
          });
          // Supplier value is a share of what we were charged for the received units.
          const value = portionValue(item.receivedValue, item.receivedQty, item.returnedQty, item.returnedValue, l.quantity);
          const updated = await tx.purchaseItem.update({
            where: { id: item.id },
            data: { returnedQty: { increment: l.quantity }, returnedValue: { increment: value } },
          });
          items.set(item.id, updated);
          supplierValue = supplierValue.plus(value);
          stockValue = stockValue.plus(mv.totalCost);
          lines.push({ itemId: item.id, variantId: item.variantId, quantity: l.quantity, value: value.toFixed(2), stockCost: mv.totalCost.toFixed(2) });
        }
        const variance = supplierValue.minus(stockValue);
        const journalEntryId = await postJournal(tx, {
          branchId: p.branchId,
          refType: 'PURCHASE_RETURN',
          refId: returnId,
          memo: `${number} — مرتجع ${p.number}`,
          createdById: user.id,
          lines: [
            { account: ACCOUNTS.SUPPLIERS, debit: supplierValue, supplierId: p.supplierId },
            { account: ACCOUNTS.INVENTORY, credit: stockValue },
            variance.greaterThan(0)
              ? { account: ACCOUNTS.PURCHASE_PRICE_VARIANCE, credit: variance }
              : { account: ACCOUNTS.PURCHASE_PRICE_VARIANCE, debit: variance.abs() },
          ],
        });
        await tx.purchaseReturn.create({
          data: { id: returnId, number, purchaseId: id, total: supplierValue, lines, reason: input.reason, journalEntryId, createdById: user.id },
        });
        await tx.purchaseInvoice.update({ where: { id }, data: { returnedTotal: { increment: supplierValue }, version: { increment: 1 } } });
        await this.audit.record(tx, { ...ctx, branchId: p.branchId }, {
          action: 'purchase.return',
          entityType: 'PurchaseReturn',
          entityId: returnId,
          after: { number, purchase: p.number, value: supplierValue.toFixed(2), lines },
          reason: input.reason,
        });
        return { id: returnId, number, total: supplierValue.toFixed(2) };
      },
      { timeout: 60_000 },
    );
    return result;
  }

  async cancel(user: AuthUser, ctx: AuditContext, id: string, reason?: string) {
    await this.prisma.$transaction(async (tx) => {
      const [p] = await tx.$queryRaw<{ status: string; branchId: string; paidTotal: Prisma.Decimal; receivedTotal: Prisma.Decimal }[]>`
        SELECT status, "branchId", "paidTotal", "receivedTotal" FROM purchase_invoices WHERE id = ${id}::uuid FOR UPDATE`;
      if (!p) throw notFound('فاتورة الشراء');
      assertBranchAccess(user, p.branchId);
      if (!['DRAFT', 'ORDERED'].includes(p.status) || !p.receivedTotal.isZero()) {
        throw conflict('PURCHASE_STATE', 'لا يمكن إلغاء فاتورة تم استلام بضاعة عليها؛ استخدم المرتجع');
      }
      if (!p.paidTotal.isZero()) throw conflict('PURCHASE_PAID', 'يوجد مدفوعات على الفاتورة؛ لا يمكن إلغاؤها');
      await tx.purchaseInvoice.update({ where: { id }, data: { status: 'CANCELLED', version: { increment: 1 } } });
      await this.audit.record(tx, ctx, { action: 'purchase.cancel', entityType: 'PurchaseInvoice', entityId: id, reason: reason ?? null });
    });
    return this.get(id);
  }
}
