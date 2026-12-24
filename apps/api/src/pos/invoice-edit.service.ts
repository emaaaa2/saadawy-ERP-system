import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { computeInvoice, dec, money as toMoney, sum, type DiscountInput } from '@saadawy/shared';
import { z } from 'zod';
import { AuditContext, AuditService } from '../audit/audit.service';
import { assertBranchAccess } from '../auth/auth.guard';
import { AuthUser } from '../auth/auth.types';
import { AppError } from '../common/errors';
import { conflict, notFound } from '../common/validation';
import { ledgerCodeOf, moveMoney } from '../finance/cash';
import { ACCOUNTS, assertPeriodOpen, cairoDate, postJournal } from '../finance/ledger';
import { applyMovement, defaultLocation } from '../inventory/inventory.engine';
import { PrismaService } from '../prisma/prisma.service';
import { customerRefSchema, decimal, discount, netPayments, paymentLineSchema, SalesService } from './sales.service';

type Tx = Prisma.TransactionClient;
const D = (v: { toString(): string } | string | number) => new Prisma.Decimal(v.toString());

export const editInvoiceSchema = z.object({
  /** The edit counter the screen loaded: a second save, or another admin's, is refused instead of overwriting. */
  editCount: z.number().int().min(0),
  lines: z
    .array(
      z.object({
        /** Existing invoice line; absent = a new product. */
        itemId: z.string().uuid().optional().nullable(),
        variantId: z.string().uuid(),
        quantity: z.number().int().positive('الكمية يجب أن تكون أكبر من صفر').max(100_000),
        unitPrice: decimal,
        discount,
      }),
    )
    .min(1, 'الفاتورة فارغة — لو عايز تلغيها استخدم إلغاء الفاتورة')
    .max(300),
  invoiceDiscount: discount,
  customer: customerRefSchema,
  salespersonId: z.string().uuid().optional().nullable(),
  payments: z.array(paymentLineSchema).max(10).default([]),
  /** Cash box the invoice's cash goes to; absent = the box it is already in. */
  cashAccountId: z.string().uuid().optional().nullable(),
  reason: z.string().trim().max(300).optional().nullable(),
});

const include = {
  items: { orderBy: { lineNo: 'asc' }, include: { variant: { select: { product: { select: { code: true } } } } } },
  payments: { orderBy: { createdAt: 'asc' }, include: { method: true, financialAccount: { select: { name: true } } } },
  salesperson: { select: { name: true } },
  shift: { select: { cashAccountId: true } },
  voucher: true,
  _count: { select: { returns: true } },
} satisfies Prisma.SalesInvoiceInclude;
type Loaded = Prisma.SalesInvoiceGetPayload<{ include: typeof include }>;

/** The invoice as people read it, kept in the edit history and the activity log. */
function snapshot(i: Loaded) {
  return {
    lines: i.items.map((l) => ({
      code: l.variant.product.code,
      name: l.nameSnapshot,
      quantity: l.quantity,
      unitPrice: l.unitPrice.toFixed(2),
      discount: l.lineDiscount.plus(l.allocatedInvoiceDiscount).toFixed(2),
      net: l.netTotal.toFixed(2),
    })),
    discount: i.lineDiscountTotal.plus(i.invoiceDiscountTotal).toFixed(2),
    total: i.grandTotal.toFixed(2),
    payments: netPayments(i.payments).map((p) => ({ method: p.method.nameAr, account: p.financialAccount.name, amount: p.amount.toFixed(2), reference: p.reference })),
    customerName: i.customerName,
    customerPhone: i.customerPhone,
    salesperson: i.salesperson?.name ?? null,
  };
}

/** Why an invoice cannot be edited at all, or null. */
function refusal(i: { status: string; channel: string; shippingOrderId: string | null }) {
  if (i.status === 'CANCELLED') return { code: 'INVOICE_STATE', message: 'الفاتورة ملغاة ومينفعش تتعدل' };
  if (i.channel !== 'POS' || i.shippingOrderId) return { code: 'INVOICE_NOT_POS', message: 'فاتورة أوردر شحن — التعديل من صفحة الأوردر' };
  return null;
}

/**
 * Editing an issued invoice (owner's spec §9, admins only). The number and issue date never change. Only differences
 * are posted, in one transaction: stock in/out per product, money per cash box / account, and one journal entry dated
 * on the invoice's own day, so that day's sales and profit stay in step. The ledgers themselves stay append-only and
 * the invoice before and after is kept for ever.
 */
@Injectable()
export class InvoiceEditService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly sales: SalesService,
  ) {}

  async byNumber(user: AuthUser, number: string) {
    const found = await this.prisma.salesInvoice.findFirst({ where: { number: { equals: number, mode: 'insensitive' }, status: { in: ['POSTED', 'CANCELLED'] } }, select: { id: true } });
    if (!found) throw notFound('الفاتورة');
    const invoice = await this.sales.get(user, found.id);
    const no = refusal(invoice);
    if (no) throw conflict(no.code, no.message);
    const location = await defaultLocation(this.prisma, invoice.branchId);
    const balances = await this.prisma.inventoryBalance.findMany({ where: { locationId: location.id, variantId: { in: invoice.items.map((i) => i.variantId) } } });
    const cash = invoice.payments.find((p) => p.method.kind === 'CASH');
    const shift = invoice.shiftId ? await this.prisma.shift.findUnique({ where: { id: invoice.shiftId }, select: { cashAccountId: true } }) : null;
    const boxes = await this.prisma.financialAccount.findMany({ where: { type: 'CASH_BOX', status: 'ACTIVE', OR: [{ branchId: null }, { branchId: invoice.branchId }] }, orderBy: { createdAt: 'asc' }, select: { id: true, name: true } });
    return {
      invoice,
      /** On the shelf now, without what this invoice already took. */
      stock: Object.fromEntries(balances.map((b) => [b.variantId, b.onHand - b.reserved])),
      cashAccountId: cash?.financialAccountId ?? shift?.cashAccountId ?? null,
      cashBoxes: boxes,
    };
  }

  async edit(user: AuthUser, ctx: AuditContext, id: string, input: z.infer<typeof editInvoiceSchema>) {
    await this.prisma.$transaction((tx) => this.editInTx(tx, user, ctx, id, input), { timeout: 60_000 });
    return this.sales.get(user, id);
  }

  private async editInTx(tx: Tx, user: AuthUser, ctx: AuditContext, id: string, input: z.infer<typeof editInvoiceSchema>) {
    // Same lock as returns and cancellation: they and other edits of this invoice wait for each other.
    await tx.$queryRaw`SELECT id FROM sales_invoices WHERE id = ${id}::uuid FOR UPDATE`;
    const inv = await tx.salesInvoice.findUnique({ where: { id }, include });
    if (!inv || !inv.number || !inv.postedAt) throw notFound('الفاتورة');
    assertBranchAccess(user, inv.branchId);
    const no = refusal(inv);
    if (no) throw conflict(no.code, no.message);
    if (inv.editCount !== input.editCount) throw conflict('INVOICE_CHANGED', 'الفاتورة اتعدلت بعد ما فتحتها — افتحها تاني وعدّل على آخر نسخة');
    const entryDate = cairoDate(inv.postedAt);
    await assertPeriodOpen(tx, entryDate);
    const number = inv.number;

    if (input.salespersonId && input.salespersonId !== inv.salespersonId) {
      const sp = await tx.employee.findUnique({ where: { id: input.salespersonId }, select: { status: true, branchId: true } });
      if (!sp || sp.status !== 'ACTIVE' || sp.branchId !== inv.branchId) throw new AppError('SALESPERSON_INVALID', 'البائع لازم يكون موظف شغال في نفس الفرع', HttpStatus.UNPROCESSABLE_ENTITY);
    }

    // ── New lines and totals ──
    const oldItems = new Map(inv.items.map((i) => [i.id, i]));
    const variants = new Map((await tx.productVariant.findMany({ where: { id: { in: input.lines.map((l) => l.variantId) } }, include: { product: true } })).map((v) => [v.id, v]));
    const used = new Set<string>();
    const lines = input.lines.map((l, n) => {
      const old = l.itemId ? oldItems.get(l.itemId) : undefined;
      if (l.itemId && (!old || old.variantId !== l.variantId || used.has(l.itemId))) throw new AppError('VALIDATION_FAILED', `السطر ${n + 1} مش من الفاتورة دي`, HttpStatus.UNPROCESSABLE_ENTITY);
      if (l.itemId) used.add(l.itemId);
      const v = variants.get(l.variantId);
      if (!v || (!old && (v.status !== 'ACTIVE' || v.product.status !== 'ACTIVE'))) throw new AppError('ITEM_UNAVAILABLE', `الصنف في السطر ${n + 1} غير متاح للبيع`, HttpStatus.UNPROCESSABLE_ENTITY, { line: n });
      const name = old?.nameSnapshot ?? (v.isDefault ? v.product.nameAr : `${v.product.nameAr} — ${v.nameAr ?? ''}`.trim());
      return { input: l, old, name, id: old?.id ?? crypto.randomUUID() };
    });
    let calc: ReturnType<typeof computeInvoice>;
    try {
      calc = computeInvoice(
        lines.map((l) => ({ key: l.id, quantity: l.input.quantity, unitPrice: l.input.unitPrice, discount: (l.input.discount ?? null) as DiscountInput })),
        (input.invoiceDiscount ?? null) as DiscountInput,
      );
    } catch (e) {
      if (e instanceof RangeError) throw new AppError('DISCOUNT_INVALID', 'الخصم أكبر من المبلغ', HttpStatus.UNPROCESSABLE_ENTITY);
      throw e;
    }
    const grand = D(calc.grandTotal.toFixed(2));
    // Goods of an exchange paid part of this invoice: that value is settled and cannot be handed back here.
    if (grand.lessThan(inv.creditTotal)) throw conflict('BELOW_CREDIT', `الفاتورة عليها رصيد استبدال ${inv.creditTotal.toFixed(2)} ومينفعش إجماليها يقل عنه`);

    // ── What is due, and how it is paid now ──
    const afterCredit = grand.minus(inv.creditTotal);
    const voucherApplied = inv.voucher ? Prisma.Decimal.min(inv.voucher.amount, afterCredit) : D(0);
    const due = afterCredit.minus(voucherApplied);
    const oldPayments = netPayments(inv.payments);
    const methods = new Map((await tx.paymentMethod.findMany({ where: { id: { in: input.payments.map((p) => p.methodId) } } })).map((m) => [m.id, m]));
    const cashBoxId = input.cashAccountId ?? oldPayments.find((p) => p.method.kind === 'CASH')?.financialAccountId ?? inv.shift?.cashAccountId ?? null;
    if (input.cashAccountId && !oldPayments.some((p) => p.financialAccountId === input.cashAccountId)) {
      const box = await tx.financialAccount.findUnique({ where: { id: input.cashAccountId } });
      if (!box || box.type !== 'CASH_BOX' || box.status !== 'ACTIVE' || (box.branchId && box.branchId !== inv.branchId)) throw notFound('الخزنة');
    }
    const paid = D(sum(input.payments.map((p) => toMoney(p.amount))).toFixed(2));
    if (paid.lessThan(due)) throw new AppError('UNDERPAID', `المدفوع أقل من المطلوب (${due.toFixed(2)})`, HttpStatus.UNPROCESSABLE_ENTITY, { due: due.toFixed(2) });
    const change = paid.minus(due);
    let changeLeft = change;
    const wanted: { methodId: string; financialAccountId: string; reference: string | null; amount: Prisma.Decimal }[] = [];
    for (const p of [...input.payments].reverse()) {
      const m = methods.get(p.methodId);
      const before = oldPayments.find((o) => o.methodId === p.methodId);
      if (!m || (!m.isActive && !before)) throw new AppError('VALIDATION_FAILED', 'طريقة دفع غير متاحة', HttpStatus.UNPROCESSABLE_ENTITY);
      let amount = D(p.amount);
      if (m.kind === 'CASH') {
        const take = Prisma.Decimal.min(amount, changeLeft);
        amount = amount.minus(take);
        changeLeft = changeLeft.minus(take);
      }
      if (amount.isZero()) continue;
      const accountId = m.usesDeviceCashBox ? cashBoxId : before?.financialAccountId ?? m.financialAccountId;
      if (!accountId) throw conflict('METHOD_NO_ACCOUNT', `طريقة الدفع ${m.nameAr} غير مربوطة بحساب`);
      wanted.push({ methodId: m.id, financialAccountId: accountId, reference: p.reference || null, amount });
    }
    if (changeLeft.greaterThan(0)) throw new AppError('OVERPAID_NONCASH', 'الدفع الإلكتروني أو بالبطاقة لا يمكن أن يزيد عن المطلوب', HttpStatus.UNPROCESSABLE_ENTITY);
    const paymentDiff = netPayments([...wanted, ...oldPayments.map((p) => ({ methodId: p.methodId, financialAccountId: p.financialAccountId, reference: p.reference, amount: p.amount.negated() }))]);
    const perAccount = new Map<string, Prisma.Decimal>();
    for (const p of paymentDiff) perAccount.set(p.financialAccountId, (perAccount.get(p.financialAccountId) ?? D(0)).plus(p.amount));

    const linesChanged =
      used.size !== inv.items.length ||
      lines.some((l, n) => {
        const c = calc.lines[n]!;
        return !l.old || l.old.quantity !== l.input.quantity || !l.old.unitPrice.equals(c.unitPrice.toFixed(2)) || !l.old.lineDiscount.equals(c.lineDiscount.toFixed(2)) || !l.old.allocatedInvoiceDiscount.equals(c.allocatedInvoiceDiscount.toFixed(2));
      });
    // A return was valued and refunded from these very lines; changing them would leave it wrong.
    if (inv._count.returns && (linesChanged || paymentDiff.length)) {
      throw conflict('INVOICE_HAS_RETURNS', 'الفاتورة عليها مرتجع: ينفع تعدّل العميل والبائع بس. لتغيير الأصناف أو الدفع اعمل مرتجع أو استبدال');
    }

    // ── Stock: only the difference of each line; goods come back before others leave ──
    const location = await defaultLocation(tx, inv.branchId);
    const base = { locationId: location.id, refType: 'SALES_INVOICE', refId: id, reason: `تعديل فاتورة ${number}`, userId: user.id };
    let costDelta = D(0);
    const back = [...inv.items.filter((i) => !used.has(i.id)).map((i) => ({ item: i, quantity: i.quantity })), ...lines.filter((l) => l.old && l.old.quantity > l.input.quantity).map((l) => ({ item: l.old!, quantity: l.old!.quantity - l.input.quantity }))];
    for (const b of back) {
      // Expiry-tracked goods go back to the batches they were sold from.
      const batches = await tx.inventoryMovement.groupBy({ by: ['batchId'], where: { refType: 'SALES_INVOICE', refLineId: b.item.id }, _sum: { quantity: true } });
      let left = b.quantity;
      for (const s of batches) {
        const quantity = Math.min(left, -(s._sum.quantity ?? 0));
        if (quantity <= 0) continue;
        const mv = await applyMovement(tx, { ...base, variantId: b.item.variantId, type: 'SALE_RETURN', quantity, unitCost: b.item.unitCost, batchId: s.batchId ?? undefined, refLineId: b.item.id });
        costDelta = costDelta.minus(mv.totalCost);
        left -= quantity;
      }
      if (left > 0) throw conflict('STOCK_MISMATCH', `حركة مخزون "${b.item.nameSnapshot}" مش مطابقة للفاتورة`);
    }
    const unitCosts = new Map<string, Prisma.Decimal>();
    for (const l of lines) {
      const had = l.old?.quantity ?? 0;
      const more = l.input.quantity - had;
      if (more <= 0) continue;
      const mv = await applyMovement(tx, { ...base, variantId: l.input.variantId, type: 'SALE', quantity: -more, refLineId: l.id });
      costDelta = costDelta.plus(mv.totalCost);
      const whole = (l.old ? l.old.unitCost.times(had) : D(0)).plus(mv.unitCost.times(more));
      unitCosts.set(l.id, D(whole.dividedBy(l.input.quantity).toFixed(4)));
    }

    // ── Journal and money: differences only ──
    const totalDelta = grand.minus(inv.grandTotal);
    const spentDelta = voucherApplied.minus(inv.voucherApplied);
    const signed = (account: string, debit: Prisma.Decimal) => (debit.isNegative() ? { account, credit: debit.negated() } : { account, debit });
    const accountLines = [];
    for (const [accountId, amount] of perAccount) if (!amount.isZero()) accountLines.push(signed(await ledgerCodeOf(tx, accountId), amount));
    const journalEntryId = await postJournal(tx, {
      date: entryDate,
      branchId: inv.branchId,
      refType: 'SALES_INVOICE',
      refId: id,
      memo: `تعديل ${number}`,
      createdById: user.id,
      lines: [
        ...accountLines,
        // The voucher is used up either way: more of it spent on the sale means less of it forfeited.
        ...(inv.voucher ? [signed(inv.voucher.source === 'MANUAL' ? ACCOUNTS.VOUCHER_GIFTS : ACCOUNTS.OTHER_INCOME, spentDelta)] : []),
        signed(ACCOUNTS.SALES, totalDelta.negated()),
        signed(ACCOUNTS.COGS, costDelta),
        signed(ACCOUNTS.INVENTORY, costDelta.negated()),
      ],
    });
    // Money in before money out, so moving a payment between boxes never fails half-way.
    for (const [accountId, amount] of [...perAccount].filter(([, a]) => !a.isZero()).sort((a, b) => b[1].comparedTo(a[1]))) {
      await moveMoney(tx, { accountId, amount, type: amount.isNegative() ? 'REFUND' : 'SALE_RECEIPT', refType: 'SALES_INVOICE', refId: id, journalEntryId, description: `تعديل ${number}`, userId: user.id });
    }
    // Dated on the invoice's day: "receipts by payment method" of that day then shows how it was really paid.
    if (paymentDiff.length) await tx.payment.createMany({ data: paymentDiff.map((p) => ({ ...p, invoiceId: id, createdById: user.id, createdAt: inv.postedAt! })) });
    if (inv.voucher && !spentDelta.isZero()) await tx.purchaseVoucher.update({ where: { id: inv.voucher.id }, data: { usedAmount: voucherApplied, forfeitedAmount: inv.voucher.amount.minus(voucherApplied) } });

    // ── The invoice itself ──
    if (linesChanged) {
      await tx.salesItem.deleteMany({ where: { invoiceId: id } });
      await tx.salesItem.createMany({
        data: lines.map((l, n) => {
          const c = calc.lines[n]!;
          return {
            id: l.id,
            invoiceId: id,
            lineNo: n + 1,
            variantId: l.input.variantId,
            quantity: l.input.quantity,
            unitPrice: D(c.unitPrice.toFixed(2)),
            lineDiscount: D(c.lineDiscount.toFixed(2)),
            allocatedInvoiceDiscount: D(c.allocatedInvoiceDiscount.toFixed(2)),
            netTotal: D(c.netTotal.toFixed(2)),
            unitCost: unitCosts.get(l.id) ?? l.old!.unitCost,
            nameSnapshot: l.name,
          };
        }),
      });
    }
    const customer = await this.sales.findOrCreateCustomer(tx, input.customer);
    await tx.salesInvoice.update({
      where: { id },
      data: {
        editCount: { increment: 1 },
        salespersonId: input.salespersonId ?? null,
        customerId: customer?.id ?? null,
        // The name typed for this invoice wins; the customer's own record is not renamed.
        customerName: input.customer?.name || customer?.name || null,
        customerPhone: customer?.phone ?? null,
        ...(linesChanged
          ? {
              subtotal: D(calc.subtotal.toFixed(2)),
              lineDiscountTotal: D(calc.lineDiscountTotal.toFixed(2)),
              invoiceDiscountType: input.invoiceDiscount?.type ?? null,
              invoiceDiscountValue: input.invoiceDiscount ? D(input.invoiceDiscount.value) : null,
              invoiceDiscountTotal: D(calc.invoiceDiscountTotal.toFixed(2)),
              grandTotal: grand,
              voucherApplied,
              costTotal: inv.costTotal.plus(costDelta),
            }
          : {}),
        // Untouched payments keep what the customer originally handed over and the change on the receipt.
        ...(paymentDiff.length ? { paidTotal: paid, changeDue: change } : {}),
      },
    });

    const after = await tx.salesInvoice.findUniqueOrThrow({ where: { id }, include });
    const [was, now] = [snapshot(inv), snapshot(after)];
    if (JSON.stringify(was) === JSON.stringify(now)) throw conflict('NOTHING_CHANGED', 'مفيش أي تعديل على الفاتورة');
    await tx.invoiceEdit.create({ data: { invoiceId: id, editNo: after.editCount, before: was, after: now, reason: input.reason || null, journalEntryId, createdById: user.id } });
    await this.audit.record(tx, { ...ctx, branchId: inv.branchId }, { action: 'sale.edit', entityType: 'SalesInvoice', entityId: id, before: { number, ...was }, after: { number, ...now }, reason: input.reason || undefined });
  }
}
