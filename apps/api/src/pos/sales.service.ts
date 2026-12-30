import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { computeInvoice, dec, money as toMoney, normalizeEgyptPhone, sum, type DiscountInput } from '@saadawy/shared';
import { z } from 'zod';
import { AuditContext, AuditService } from '../audit/audit.service';
import { assertBranchAccess } from '../auth/auth.guard';
import { AuthUser } from '../auth/auth.types';
import { AppError } from '../common/errors';
import { INVOICE_SEQUENCE, nextInvoiceNumber, nextSequence } from '../common/sequences';
import { conflict, notFound } from '../common/validation';
import { ledgerCodeOf, moveMoney } from '../finance/cash';
import { ACCOUNTS, postJournal } from '../finance/ledger';
import { applyMovement, defaultLocation } from '../inventory/inventory.engine';
import { PrismaService } from '../prisma/prisma.service';
import { verifyOverride } from './override';
import { requireDevice, requireOpenShift } from './shifts.service';
import { VouchersService } from './vouchers.service';

type Tx = Prisma.TransactionClient;
const D = (v: { toString(): string } | string | number) => new Prisma.Decimal(v.toString());

export const decimal = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d+(\.\d{1,2})?$/.test(v), 'رقم غير صحيح');
export const discount = z.object({ type: z.enum(['PERCENT', 'AMOUNT']), value: decimal }).nullable().optional();

export const saleLineSchema = z.object({
  variantId: z.string().uuid(),
  quantity: z.number().int().positive('الكمية يجب أن تكون أكبر من صفر').max(100_000),
  discount,
});

export const customerRefSchema = z
  .object({
    id: z.string().uuid().optional().nullable(),
    name: z.string().trim().max(120).optional().nullable(),
    phone: z.string().trim().max(30).optional().nullable(),
  })
  .optional()
  .nullable();

export const paymentLineSchema = z.object({
  methodId: z.string().uuid(),
  amount: decimal.refine((v) => Number(v) > 0, 'المبلغ يجب أن يكون أكبر من صفر'),
  reference: z.string().trim().max(100).optional().nullable(),
});

export const saleSchema = z.object({
  lines: z.array(saleLineSchema).min(1, 'الفاتورة فارغة').max(300),
  invoiceDiscount: discount,
  customer: customerRefSchema,
  salespersonId: z.string().uuid().optional().nullable(),
  payments: z.array(paymentLineSchema).max(10).default([]),
  approvalToken: z.string().max(2000).optional().nullable(),
  /** Purchase voucher the cashier activated: pays up to the invoice total; whatever is left of it is forfeited. */
  voucherCode: z.string().trim().min(4).max(20).optional().nullable(),
  heldInvoiceId: z.string().uuid().optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});

export const heldSchema = z.object({
  lines: z.array(saleLineSchema).min(1).max(300),
  invoiceDiscount: discount,
  customer: customerRefSchema,
  label: z.string().trim().max(100).optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});

export const listInvoicesSchema = z.object({
  q: z.string().trim().max(60).optional(),
  status: z.enum(['POSTED', 'CANCELLED']).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  deviceId: z.string().uuid().optional(),
  shiftId: z.string().uuid().optional(),
  userId: z.string().uuid().optional(),
  methodId: z.string().uuid().optional(),
  channel: z.enum(['POS', 'SHIPPING']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
});

export interface SaleContext {
  user: AuthUser;
  ctx: AuditContext;
  deviceId: string | undefined;
  idempotencyKey: string;
  /** Store credit from an exchange (value of returned goods applied to this invoice). */
  creditAmount?: Prisma.Decimal;
  /** Set when the invoice is created by a return/exchange (permission already checked there). */
  viaExchangeOf?: string;
}

const invoiceInclude = {
  items: {
    orderBy: { lineNo: 'asc' },
    include: {
      variant: {
        select: {
          id: true,
          nameAr: true,
          nameEn: true,
          isDefault: true,
          barcodes: { where: { kind: 'INTERNAL' }, select: { value: true } },
          product: { select: { id: true, code: true, nameAr: true, nameEn: true } },
        },
      },
    },
  },
  payments: { orderBy: { createdAt: 'asc' }, include: { method: { select: { id: true, kind: true, nameAr: true, nameEn: true } } } },
  returns: { orderBy: { createdAt: 'asc' }, include: { items: true } },
  customer: { select: { id: true, code: true, name: true, phone: true } },
  device: { select: { code: true, name: true } },
  shift: { select: { number: true } },
  branch: { select: { code: true, nameAr: true, nameEn: true, address: true, phone: true } },
  voucher: { select: { code: true, amount: true } },
  edits: { orderBy: { editNo: 'asc' } },
} satisfies Prisma.SalesInvoiceInclude;

/**
 * Payment rows are append-only: correcting an invoice's payments adds rows (minus the old, plus the new). What the
 * invoice was paid with is their net, one line per method, account and reference.
 */
export function netPayments<T extends { methodId: string; financialAccountId: string; reference: string | null; amount: Prisma.Decimal }>(rows: T[]): T[] {
  const net = new Map<string, T>();
  for (const p of rows) {
    const key = `${p.methodId}|${p.financialAccountId}|${p.reference ?? ''}`;
    const seen = net.get(key);
    net.set(key, seen ? { ...seen, amount: seen.amount.plus(p.amount) } : p);
  }
  return [...net.values()].filter((p) => !p.amount.isZero());
}

@Injectable()
export class SalesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly vouchers: VouchersService,
  ) {}

  // ───────────────────────── helpers ─────────────────────────

  async findOrCreateCustomer(tx: Tx, ref: z.infer<typeof customerRefSchema>) {
    if (!ref) return null;
    if (ref.id) {
      const c = await tx.customer.findUnique({ where: { id: ref.id } });
      if (!c) throw notFound('العميل');
      return c;
    }
    const phone = ref.phone ? normalizeEgyptPhone(ref.phone) : null;
    if (ref.phone && !phone) throw new AppError('VALIDATION_FAILED', 'رقم الهاتف غير صحيح', HttpStatus.UNPROCESSABLE_ENTITY, { fields: { 'customer.phone': 'رقم الهاتف غير صحيح' } });
    if (!phone) return null; // a name alone is printed on the invoice, but no customer record is created
    // R17: one customer per normalised phone number.
    const existing = await tx.customer.findUnique({ where: { phone } });
    if (existing) return existing;
    const code = Number((await nextSequence(tx, 'CUSTOMER', { padding: 0, start: 1 })).value);
    return tx.customer.create({ data: { code, name: ref.name?.trim() || 'عميل', phone } });
  }

  /**
   * Discount policy (R10): any discount needs sales.discount.apply; per line the total discount (own + share of the
   * invoice discount) may not exceed the product's max %, further capped by the cashier's role limit when one is set.
   * Above that, sales.discount.override or a supervisor approval token is required.
   */
  checkDiscounts(
    user: AuthUser,
    approvalToken: string | null | undefined,
    lines: { gross: Prisma.Decimal | { toString(): string }; discount: { toString(): string }; productMax: Prisma.Decimal; name: string }[],
  ): string | null {
    const anyDiscount = lines.some((l) => !dec(l.discount.toString()).isZero());
    if (!anyDiscount) return null;
    const approver = verifyOverride(approvalToken, 'sales.discount.override');
    if (approver) return approver;
    if (!user.permissions.has('sales.discount.apply') && !user.permissions.has('sales.discount.override')) {
      throw new AppError('DISCOUNT_APPROVAL_REQUIRED', 'ليس لديك صلاحية الخصم — مطلوب موافقة مشرف', HttpStatus.FORBIDDEN);
    }
    if (user.permissions.has('sales.discount.override')) return null;
    const roleCaps = user.roles.map((r) => r.maxDiscountPercent).filter((v): v is string => v !== null);
    const roleCap = roleCaps.length ? Math.max(...roleCaps.map(Number)) : null;
    for (const l of lines) {
      const gross = dec(l.gross.toString());
      if (gross.isZero()) continue;
      const pct = dec(l.discount.toString()).times(100).dividedBy(gross);
      const limit = roleCap === null ? Number(l.productMax) : Math.min(Number(l.productMax), roleCap);
      if (pct.greaterThan(limit + 0.0001)) {
        throw new AppError('DISCOUNT_APPROVAL_REQUIRED', `الخصم على "${l.name}" (${pct.toFixed(1)}%) أكبر من المسموح (${limit}%) — مطلوب موافقة مشرف`, HttpStatus.FORBIDDEN, {
          limit,
          requested: Number(pct.toFixed(2)),
        });
      }
    }
    return null;
  }

  async priceLines(tx: Tx, lines: z.infer<typeof saleLineSchema>[]) {
    const variants = await tx.productVariant.findMany({
      where: { id: { in: [...new Set(lines.map((l) => l.variantId))] } },
      include: { product: true },
    });
    const byId = new Map(variants.map((v) => [v.id, v]));
    return lines.map((l, n) => {
      const v = byId.get(l.variantId);
      if (!v || v.status !== 'ACTIVE' || v.product.status !== 'ACTIVE') {
        throw new AppError('ITEM_UNAVAILABLE', `الصنف في السطر ${n + 1} غير متاح للبيع`, HttpStatus.UNPROCESSABLE_ENTITY, { line: n });
      }
      // Prices always come from the server, never from the browser.
      const unitPrice = v.salePrice ?? v.product.salePrice;
      const name = v.isDefault ? v.product.nameAr : `${v.product.nameAr} — ${v.nameAr ?? ''}`.trim();
      return { input: l, variant: v, unitPrice, name };
    });
  }

  // ───────────────────────── post a sale ─────────────────────────

  /**
   * One database transaction (R10): number, stock (FEFO, never negative), cost snapshot, payments into the right cash
   * box / accounts, journal (sales, COGS) and audit. Either everything is saved or nothing is.
   */
  async postSaleInTx(tx: Tx, sc: SaleContext, input: z.infer<typeof saleSchema>) {
    const { user } = sc;
    const device = await requireDevice(tx, user, sc.deviceId);
    const shift = await requireOpenShift(tx, device.id);
    if (!user.permissions.has('sales.invoice.create')) throw new AppError('FORBIDDEN', 'ليس لديك صلاحية البيع', HttpStatus.FORBIDDEN);

    // The salesperson credited with the sale (commission): an active employee of this till's branch.
    if (input.salespersonId) {
      const sp = await tx.employee.findUnique({ where: { id: input.salespersonId }, select: { status: true, branchId: true } });
      if (!sp || sp.status !== 'ACTIVE' || sp.branchId !== device.branchId) {
        throw new AppError('SALESPERSON_INVALID', 'البائع لازم يكون موظف شغال في نفس الفرع', HttpStatus.UNPROCESSABLE_ENTITY, { fields: { salespersonId: 'البائع لازم يكون موظف شغال في نفس الفرع' } });
      }
    }
    const priced = await this.priceLines(tx, input.lines);
    const calc = computeInvoice(
      priced.map((p, n) => ({ key: String(n), quantity: p.input.quantity, unitPrice: p.unitPrice.toString(), discount: (p.input.discount ?? null) as DiscountInput })),
      (input.invoiceDiscount ?? null) as DiscountInput,
    );
    const approver = this.checkDiscounts(
      user,
      input.approvalToken,
      calc.lines.map((l, n) => ({ gross: l.gross, discount: l.lineDiscount.plus(l.allocatedInvoiceDiscount), productMax: priced[n]!.variant.product.maxDiscountPercent, name: priced[n]!.name })),
    );

    // Payments: only cash may exceed what is due (change is given back in cash).
    const grand = calc.grandTotal;
    const credit = sc.creditAmount ? dec(sc.creditAmount.toString()) : dec(0);
    // A purchase voucher pays after any exchange credit, up to what is still due; the rest of it is forfeited.
    const voucher = input.voucherCode ? await this.vouchers.useInTx(tx, input.voucherCode, D(toMoney(grand.minus(credit)).toFixed(2))) : null;
    const voucherApplied = voucher ? dec(voucher.applied.toString()) : dec(0);
    const due = grand.minus(credit).minus(voucherApplied);
    const methods = await tx.paymentMethod.findMany({ where: { id: { in: input.payments.map((p) => p.methodId) } } });
    const methodById = new Map(methods.map((m) => [m.id, m]));
    for (const p of input.payments) {
      const m = methodById.get(p.methodId);
      if (!m || !m.isActive) throw new AppError('VALIDATION_FAILED', 'طريقة دفع غير متاحة', HttpStatus.UNPROCESSABLE_ENTITY);
    }
    const paid = sum(input.payments.map((p) => toMoney(p.amount)));
    const nonCash = sum(input.payments.filter((p) => methodById.get(p.methodId)!.kind !== 'CASH').map((p) => toMoney(p.amount)));
    if (due.isNegative() && input.payments.length) throw conflict('NO_PAYMENT_NEEDED', 'رصيد المرتجع يغطي الفاتورة؛ لا داعي للدفع');
    if (paid.lessThan(due.isNegative() ? dec(0) : due)) {
      throw new AppError('UNDERPAID', `المدفوع أقل من المطلوب (${toMoney(due).toFixed(2)})`, HttpStatus.UNPROCESSABLE_ENTITY, { due: toMoney(due).toFixed(2) });
    }
    if (nonCash.greaterThan(due.isNegative() ? dec(0) : due)) throw new AppError('OVERPAID_NONCASH', 'الدفع الإلكتروني أو بالبطاقة لا يمكن أن يزيد عن المطلوب', HttpStatus.UNPROCESSABLE_ENTITY);
    const change = paid.minus(due.isNegative() ? dec(0) : due);

    // Everything that only reads comes first: the gapless number below locks the branch counter until commit, so
    // every sale of the branch queues behind it — the shorter that window, the more cashiers can sell at once.
    const customer = await this.findOrCreateCustomer(tx, input.customer);
    const location = await defaultLocation(tx, device.branchId);
    const invoiceId = crypto.randomUUID();
    const accountIds = [...new Set(input.payments.map((p) => { const m = methodById.get(p.methodId)!; return m.usesDeviceCashBox ? shift.cashAccountId : m.financialAccountId; }).filter((x): x is string => !!x))];
    const codeOf = new Map(await Promise.all(accountIds.map(async (id) => [id, await ledgerCodeOf(tx, id)] as const)));
    const number = (await nextInvoiceNumber(tx)).formatted;

    // Stock out line by line (FEFO; expired batches are never sold).
    let costTotal = dec(0);
    const items: Prisma.SalesItemCreateManyInput[] = [];
    for (const [n, p] of priced.entries()) {
      const l = calc.lines[n]!;
      const itemId = crypto.randomUUID();
      const mv = await applyMovement(tx, {
        variantId: p.variant.id,
        locationId: location.id,
        type: 'SALE',
        quantity: -p.input.quantity,
        refType: 'SALES_INVOICE',
        refId: invoiceId,
        refLineId: itemId,
        reason: number,
        userId: user.id,
      });
      costTotal = costTotal.plus(mv.totalCost.toString());
      items.push({
        id: itemId,
        invoiceId,
        lineNo: n + 1,
        variantId: p.variant.id,
        quantity: p.input.quantity,
        unitPrice: D(l.unitPrice.toFixed(2)),
        lineDiscount: D(l.lineDiscount.toFixed(2)),
        allocatedInvoiceDiscount: D(l.allocatedInvoiceDiscount.toFixed(2)),
        netTotal: D(l.netTotal.toFixed(2)),
        unitCost: mv.unitCost,
        nameSnapshot: p.name,
      });
    }

    // Applied money per account (cash applied = received − change).
    const applied = new Map<string, { accountId: string; amount: Prisma.Decimal }>();
    const paymentRows: Prisma.PaymentCreateManyInput[] = [];
    let changeLeft = change;
    for (const p of [...input.payments].reverse()) {
      const m = methodById.get(p.methodId)!;
      let amount = toMoney(p.amount);
      if (m.kind === 'CASH' && changeLeft.greaterThan(0)) {
        const take = changeLeft.greaterThan(amount) ? amount : changeLeft;
        amount = amount.minus(take);
        changeLeft = changeLeft.minus(take);
      }
      if (amount.isZero()) continue;
      const accountId = m.usesDeviceCashBox ? shift.cashAccountId : m.financialAccountId;
      if (!accountId) throw conflict('METHOD_NO_ACCOUNT', `طريقة الدفع ${m.nameAr} غير مربوطة بحساب`);
      const a = applied.get(accountId) ?? { accountId, amount: D(0) };
      a.amount = a.amount.plus(amount.toFixed(2));
      applied.set(accountId, a);
      paymentRows.push({ invoiceId, methodId: m.id, financialAccountId: accountId, amount: D(amount.toFixed(2)), reference: p.reference ?? null, createdById: user.id });
    }

    const cost = D(toMoney(costTotal).toFixed(2));
    const grandD = D(grand.toFixed(2));
    const lines = [
      ...(await Promise.all([...applied.values()].map(async (a) => ({ account: codeOf.get(a.accountId) ?? (await ledgerCodeOf(tx, a.accountId)), debit: a.amount })))),
      ...(credit.isZero() ? [] : [{ account: ACCOUNTS.EXCHANGE_CLEARING, debit: D(credit.greaterThan(grand) ? grand.toFixed(2) : credit.toFixed(2)) }]),
      // The voucher leaves the liability in full: the spent part pays the sale, the unspent part is forfeited.
      ...(voucher
        ? [
            { account: ACCOUNTS.PURCHASE_VOUCHERS, debit: voucher.voucher.amount },
            { account: voucher.voucher.source === 'MANUAL' ? ACCOUNTS.VOUCHER_GIFTS : ACCOUNTS.OTHER_INCOME, credit: voucher.forfeited },
          ]
        : []),
      { account: ACCOUNTS.SALES, credit: grandD },
      { account: ACCOUNTS.COGS, debit: cost },
      { account: ACCOUNTS.INVENTORY, credit: cost },
    ];
    const journalEntryId = await postJournal(tx, { branchId: device.branchId, refType: 'SALES_INVOICE', refId: invoiceId, memo: number, createdById: user.id, lines });

    await tx.salesInvoice.create({
      data: {
        id: invoiceId,
        number,
        idempotencyKey: sc.idempotencyKey,
        branchId: device.branchId,
        deviceId: device.id,
        shiftId: shift.id,
        salespersonId: input.salespersonId ?? user.employeeId ?? null,
        createdById: user.id,
        customerId: customer?.id ?? null,
        customerName: customer?.name ?? input.customer?.name ?? null,
        customerPhone: customer?.phone ?? null,
        channel: 'POS',
        status: 'POSTED',
        subtotal: D(calc.subtotal.toFixed(2)),
        lineDiscountTotal: D(calc.lineDiscountTotal.toFixed(2)),
        invoiceDiscountType: input.invoiceDiscount?.type ?? null,
        invoiceDiscountValue: input.invoiceDiscount ? D(input.invoiceDiscount.value) : null,
        invoiceDiscountTotal: D(calc.invoiceDiscountTotal.toFixed(2)),
        grandTotal: grandD,
        paidTotal: D(paid.toFixed(2)),
        changeDue: D(change.toFixed(2)),
        creditTotal: D((credit.greaterThan(grand) ? grand : credit).toFixed(2)),
        voucherId: voucher?.voucher.id ?? null,
        voucherApplied: voucher ? voucher.applied : D(0),
        costTotal: cost,
        discountApprovedById: approver,
        notes: input.notes ?? null,
        postedAt: new Date(),
      },
    });
    await tx.salesItem.createMany({ data: items });
    if (paymentRows.length) await tx.payment.createMany({ data: paymentRows });
    if (voucher) await this.vouchers.markUsedInTx(tx, { ...sc.ctx, deviceId: device.id }, voucher.voucher.id, { id: invoiceId, number, branchId: device.branchId }, voucher.applied, voucher.forfeited, user.id);
    for (const a of applied.values()) {
      await moveMoney(tx, { accountId: a.accountId, amount: a.amount, type: 'SALE_RECEIPT', refType: 'SALES_INVOICE', refId: invoiceId, journalEntryId, description: number, userId: user.id });
    }
    if (input.heldInvoiceId) {
      await tx.salesInvoice.updateMany({ where: { id: input.heldInvoiceId, status: 'HELD' }, data: { status: 'CANCELLED', cancelledAt: new Date(), cancelReason: `استُكملت في ${number}` } });
    }
    await this.audit.record(tx, { ...sc.ctx, branchId: device.branchId, deviceId: device.id }, {
      action: 'sale.post',
      entityType: 'SalesInvoice',
      entityId: invoiceId,
      after: {
        number,
        total: grandD.toFixed(2),
        discount: calc.lineDiscountTotal.plus(calc.invoiceDiscountTotal).toFixed(2),
        ...(approver ? { discountApprovedBy: approver } : {}),
        ...(sc.viaExchangeOf ? { exchangeOf: sc.viaExchangeOf } : {}),
        ...(voucher ? { voucher: voucher.voucher.code, voucherApplied: voucher.applied.toFixed(2) } : {}),
      },
    });
    return invoiceId;
  }

  /** Who can be chosen as salesperson at this till: active employees of its branch (names only, no pay data). */
  async salespeople(user: AuthUser, deviceId: string | undefined) {
    const device = await requireDevice(this.prisma, user, deviceId);
    return this.prisma.employee.findMany({ where: { branchId: device.branchId, status: 'ACTIVE' }, orderBy: { name: 'asc' }, select: { id: true, code: true, name: true } });
  }

  /**
   * The number the next invoice of this till's branch will get, for display while the cashier works. Read-only: it
   * reserves nothing. The real number is taken when the sale is confirmed (one counter for the shop, row-locked), so if
   * another till confirms first this one simply moves on to the following number; two invoices never share a number.
   */
  async nextInvoiceNumber(user: AuthUser, deviceId: string | undefined) {
    await requireDevice(this.prisma, user, deviceId);
    const row = await this.prisma.documentSequence.findUnique({ where: { key: INVOICE_SEQUENCE.key } });
    return { number: (row?.nextValue ?? BigInt(INVOICE_SEQUENCE.start)).toString() };
  }

  /** Idempotent: the same Idempotency-Key always returns the same invoice and never sells twice (R10). */
  async create(user: AuthUser, ctx: AuditContext, deviceId: string | undefined, idempotencyKey: string, input: z.infer<typeof saleSchema>) {
    const existing = await this.prisma.salesInvoice.findUnique({ where: { idempotencyKey } });
    if (existing) return this.replay(existing, user);
    // Taken out of the website first (outside the transaction: it is a call over the internet).
    if (input.voucherCode) await this.vouchers.holdOnWebsite(input.voucherCode);
    try {
      const id = await this.prisma.$transaction((tx) => this.postSaleInTx(tx, { user, ctx, deviceId, idempotencyKey }, input), { timeout: 30_000 });
      return { replayed: false, invoice: await this.get(user, id) };
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002' && String(e.meta?.target ?? '').includes('idempotencyKey')) {
        const again = await this.prisma.salesInvoice.findUniqueOrThrow({ where: { idempotencyKey } });
        return this.replay(again, user);
      }
      throw e;
    }
  }

  private async replay(inv: { id: string; createdById: string; status: string }, user: AuthUser) {
    if (inv.createdById !== user.id || inv.status === 'HELD') throw new AppError('IDEMPOTENCY_KEY_REUSED', 'مفتاح العملية مستخدم لعملية أخرى', HttpStatus.UNPROCESSABLE_ENTITY);
    return { replayed: true, invoice: await this.get(user, inv.id) };
  }

  // ───────────────────────── held invoices ─────────────────────────

  async hold(user: AuthUser, ctx: AuditContext, deviceId: string | undefined, input: z.infer<typeof heldSchema>) {
    return this.prisma.$transaction(async (tx) => {
      const device = await requireDevice(tx, user, deviceId);
      const priced = await this.priceLines(tx, input.lines);
      const calc = computeInvoice(
        priced.map((p, n) => ({ key: String(n), quantity: p.input.quantity, unitPrice: p.unitPrice.toString(), discount: (p.input.discount ?? null) as DiscountInput })),
        (input.invoiceDiscount ?? null) as DiscountInput,
      );
      const customer = input.customer?.phone || input.customer?.id ? await this.findOrCreateCustomer(tx, input.customer) : null;
      const id = crypto.randomUUID();
      await tx.salesInvoice.create({
        data: {
          id,
          idempotencyKey: crypto.randomUUID(),
          branchId: device.branchId,
          deviceId: device.id,
          createdById: user.id,
          customerId: customer?.id ?? null,
          customerName: customer?.name ?? input.customer?.name ?? null,
          customerPhone: customer?.phone ?? null,
          status: 'HELD',
          subtotal: D(calc.subtotal.toFixed(2)),
          lineDiscountTotal: D(calc.lineDiscountTotal.toFixed(2)),
          invoiceDiscountType: input.invoiceDiscount?.type ?? null,
          invoiceDiscountValue: input.invoiceDiscount ? D(input.invoiceDiscount.value) : null,
          invoiceDiscountTotal: D(calc.invoiceDiscountTotal.toFixed(2)),
          grandTotal: D(calc.grandTotal.toFixed(2)),
          heldAt: new Date(),
          heldLabel: input.label ?? customer?.name ?? input.customer?.name ?? null,
          notes: input.notes ?? null,
        },
      });
      // Held invoices do not touch stock; quantities are re-checked when the sale is completed.
      await tx.salesItem.createMany({
        data: priced.map((p, n) => ({
          invoiceId: id,
          lineNo: n + 1,
          variantId: p.variant.id,
          quantity: p.input.quantity,
          unitPrice: D(calc.lines[n]!.unitPrice.toFixed(2)),
          lineDiscount: D(calc.lines[n]!.lineDiscount.toFixed(2)),
          allocatedInvoiceDiscount: D(calc.lines[n]!.allocatedInvoiceDiscount.toFixed(2)),
          netTotal: D(calc.lines[n]!.netTotal.toFixed(2)),
          unitCost: D(0),
          nameSnapshot: p.name,
        })),
      });
      await this.audit.record(tx, { ...ctx, deviceId: device.id }, { action: 'sale.hold', entityType: 'SalesInvoice', entityId: id, after: { total: calc.grandTotal.toFixed(2), label: input.label } });
      return { id };
    });
  }

  async heldList(user: AuthUser, deviceId: string | undefined) {
    const device = await requireDevice(this.prisma, user, deviceId);
    return this.prisma.salesInvoice.findMany({
      where: { status: 'HELD', branchId: device.branchId },
      orderBy: { heldAt: 'desc' },
      include: {
        items: { orderBy: { lineNo: 'asc' }, select: { variantId: true, quantity: true, lineDiscount: true, nameSnapshot: true, unitPrice: true } },
        device: { select: { code: true } },
      },
    });
  }

  async cancelHeld(user: AuthUser, ctx: AuditContext, id: string) {
    const res = await this.prisma.salesInvoice.updateMany({ where: { id, status: 'HELD', ...(user.isSuperAdmin ? {} : { branchId: { in: user.branches.map((b) => b.id) } }) }, data: { status: 'CANCELLED', cancelledAt: new Date(), cancelReason: 'حذف فاتورة معلقة' } });
    if (!res.count) throw notFound('الفاتورة المعلقة');
    await this.audit.recordStandalone(ctx, { action: 'sale.hold_cancel', entityType: 'SalesInvoice', entityId: id });
    return { ok: true };
  }

  // ───────────────────────── read ─────────────────────────

  async get(user: AuthUser, id: string) {
    const inv = await this.prisma.salesInvoice.findUnique({ where: { id }, include: invoiceInclude });
    if (!inv || inv.status === 'DRAFT') throw notFound('الفاتورة');
    assertBranchAccess(user, inv.branchId);
    const showProfit = user.permissions.has('reports.view_profit') || user.permissions.has('products.view_cost');
    const userIds = [inv.createdById, inv.discountApprovedById, ...inv.edits.map((e) => e.createdById), ...inv.returns.map((r) => r.createdById)].filter((x): x is string => !!x);
    const users = new Map((await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
    const returnedByItem = new Map<string, Prisma.Decimal>();
    for (const r of inv.returns) for (const ri of r.items) if (ri.salesItemId) returnedByItem.set(ri.salesItemId, (returnedByItem.get(ri.salesItemId) ?? D(0)).plus(ri.refundAmount));
    const salesperson = inv.salespersonId ? await this.prisma.employee.findUnique({ where: { id: inv.salespersonId }, select: { name: true } }) : null;
    return {
      ...inv,
      payments: netPayments(inv.payments),
      edits: inv.edits.map((e) => ({ ...e, createdByName: users.get(e.createdById) ?? null })),
      createdByName: users.get(inv.createdById) ?? null,
      salespersonName: salesperson?.name ?? null,
      discountApprovedByName: inv.discountApprovedById ? users.get(inv.discountApprovedById) ?? null : null,
      items: inv.items.map((i) => ({
        ...i,
        refundedAmount: (returnedByItem.get(i.id) ?? D(0)).toFixed(2),
        ...(showProfit ? {} : { unitCost: undefined }),
      })),
      returns: inv.returns.map((r) => ({ ...r, createdByName: users.get(r.createdById) ?? null })),
      costTotal: showProfit ? inv.costTotal : undefined,
      profit: showProfit ? inv.grandTotal.minus(inv.costTotal).toFixed(2) : undefined,
    };
  }

  async list(user: AuthUser, f: z.infer<typeof listInvoicesSchema>) {
    const q = f.q;
    const phone = q ? normalizeEgyptPhone(q) : null;
    const where: Prisma.SalesInvoiceWhereInput = {
      status: f.status ? f.status : { in: ['POSTED', 'CANCELLED'] },
      ...(user.isSuperAdmin ? {} : { branchId: { in: user.branches.map((b) => b.id) } }),
      ...(q
        ? {
            OR: [
              { number: { contains: q, mode: 'insensitive' } },
              { customerName: { contains: q, mode: 'insensitive' } },
              ...(phone ? [{ customerPhone: phone }] : []),
            ],
          }
        : {}),
      ...(f.from || f.to ? { postedAt: { ...(f.from ? { gte: f.from } : {}), ...(f.to ? { lt: new Date(f.to.getTime() + 86_400_000) } : {}) } } : {}),
      ...(f.deviceId ? { deviceId: f.deviceId } : {}),
      ...(f.shiftId ? { shiftId: f.shiftId } : {}),
      ...(f.userId ? { createdById: f.userId } : {}),
      ...(f.channel ? { channel: f.channel } : {}),
      ...(f.methodId ? { payments: { some: { methodId: f.methodId } } } : {}),
    };
    const [total, rows, sums] = await Promise.all([
      this.prisma.salesInvoice.count({ where }),
      this.prisma.salesInvoice.findMany({
        where,
        orderBy: { postedAt: 'desc' },
        skip: (f.page - 1) * f.pageSize,
        take: f.pageSize,
        include: { payments: { include: { method: { select: { nameAr: true, nameEn: true, kind: true } } } }, device: { select: { code: true } }, _count: { select: { items: true, returns: true } } },
      }),
      this.prisma.salesInvoice.aggregate({ where: { ...where, status: 'POSTED' }, _sum: { grandTotal: true, returnedTotal: true } }),
    ]);
    const users = new Map((await this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.createdById))] } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
    return {
      total,
      page: f.page,
      pageSize: f.pageSize,
      totals: { sales: (sums._sum.grandTotal ?? D(0)).toFixed(2), returns: (sums._sum.returnedTotal ?? D(0)).toFixed(2) },
      items: rows.map((r) => ({ ...r, payments: netPayments(r.payments), costTotal: undefined, createdByName: users.get(r.createdById) ?? null })),
    };
  }

  async markPrinted(user: AuthUser, ctx: AuditContext, id: string) {
    const inv = await this.prisma.salesInvoice.findUnique({ where: { id } });
    if (!inv) throw notFound('الفاتورة');
    assertBranchAccess(user, inv.branchId);
    const updated = await this.prisma.salesInvoice.update({ where: { id }, data: { printCount: { increment: 1 } } });
    // Reprints are logged (a reprint can be used to fake a second sale).
    if (updated.printCount > 1) await this.audit.recordStandalone(ctx, { action: 'sale.reprint', entityType: 'SalesInvoice', entityId: id, after: { printCount: updated.printCount } });
    return { printCount: updated.printCount };
  }

  async paymentMethods() {
    return this.prisma.paymentMethod.findMany({ where: { isActive: true }, orderBy: { sortOrder: 'asc' }, select: { id: true, kind: true, nameAr: true, nameEn: true } });
  }

  async searchCustomers(q: string) {
    const phone = normalizeEgyptPhone(q);
    return this.prisma.customer.findMany({
      where: { status: 'ACTIVE', OR: [{ name: { contains: q, mode: 'insensitive' } }, ...(phone ? [{ phone }] : [{ phone: { contains: q.replace(/\D/g, '') || '—' } }]), ...(/^\d+$/.test(q) ? [{ code: Number(q) }] : [])] },
      take: 10,
      orderBy: { code: 'asc' },
      select: { id: true, code: true, name: true, phone: true },
    });
  }

  async quickCreateCustomer(ctx: AuditContext, input: { name: string; phone: string }) {
    return this.prisma.$transaction(async (tx) => {
      const phone = normalizeEgyptPhone(input.phone);
      if (!phone) throw new AppError('VALIDATION_FAILED', 'رقم الهاتف غير صحيح', HttpStatus.UNPROCESSABLE_ENTITY, { fields: { phone: 'رقم الهاتف غير صحيح' } });
      const existing = await tx.customer.findUnique({ where: { phone } });
      if (existing) return { ...existing, existed: true };
      const c = await this.findOrCreateCustomer(tx, { name: input.name, phone });
      await this.audit.record(tx, ctx, { action: 'customer.create', entityType: 'Customer', entityId: c!.id, after: { name: c!.name, phone } });
      return { ...c!, existed: false };
    });
  }
}
