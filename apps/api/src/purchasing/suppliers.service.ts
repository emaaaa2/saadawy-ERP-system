import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { money as toMoney, normalizeEgyptPhone } from '@saadawy/shared';
import { z } from 'zod';
import { AuditContext, AuditService } from '../audit/audit.service';
import { assertBranchAccess } from '../auth/auth.guard';
import { AuthUser } from '../auth/auth.types';
import { AppError } from '../common/errors';
import { branchDocument, nextSequence } from '../common/sequences';
import { conflict, notFound } from '../common/validation';
import { ledgerCodeOf, moveMoney } from '../finance/cash';
import { ACCOUNTS, postJournal } from '../finance/ledger';
import { PrismaService } from '../prisma/prisma.service';
import { paymentSchema, refundSchema, supplierSchema, updateSupplierSchema } from './purchasing.schemas';

const D = (v: string | number | Prisma.Decimal) => new Prisma.Decimal(v.toString());

@Injectable()
export class SuppliersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Supplier balances from the ledger: + = we owe the supplier, − = supplier owes us / advance paid. */
  async balances(ids?: string[]) {
    // No suppliers (empty list, or a search with no match): nothing to look up, and IN () is not valid SQL.
    if (ids && ids.length === 0) return new Map<string, Prisma.Decimal>();
    const rows = await this.prisma.$queryRaw<{ supplierId: string; balance: Prisma.Decimal }[]>`
      SELECT l."supplierId", SUM(l.credit - l.debit) AS balance
      FROM journal_lines l JOIN ledger_accounts a ON a.id = l."ledgerAccountId"
      WHERE a.code = ${ACCOUNTS.SUPPLIERS} AND l."supplierId" IS NOT NULL
        ${ids ? Prisma.sql`AND l."supplierId" IN (${Prisma.join(ids.map((i) => Prisma.sql`${i}::uuid`))})` : Prisma.empty}
      GROUP BY l."supplierId"`;
    return new Map(rows.map((r) => [r.supplierId, r.balance]));
  }

  async list(q?: string, status?: string) {
    const where: Prisma.SupplierWhereInput = {
      ...(status ? { status: status as 'ACTIVE' | 'INACTIVE' } : { status: { not: 'ARCHIVED' } }),
      ...(q
        ? {
            OR: [
              { name: { contains: q, mode: 'insensitive' } },
              { companyName: { contains: q, mode: 'insensitive' } },
              { phone: { contains: normalizeEgyptPhone(q) ?? q } },
              ...(/^\d+$/.test(q) ? [{ code: Number(q) }] : []),
            ],
          }
        : {}),
    };
    const rows = await this.prisma.supplier.findMany({ where, orderBy: { code: 'asc' } });
    const bal = await this.balances(rows.map((r) => r.id));
    const overdue = await this.prisma.$queryRaw<{ supplierId: string; amount: Prisma.Decimal; count: bigint }[]>`
      SELECT "supplierId", SUM("receivedTotal" - "returnedTotal" - "paidTotal") AS amount, COUNT(*)::bigint AS count
      FROM purchase_invoices
      WHERE status <> 'CANCELLED' AND "dueDate" < CURRENT_DATE AND "receivedTotal" - "returnedTotal" - "paidTotal" > 0
      GROUP BY "supplierId"`;
    const od = new Map(overdue.map((o) => [o.supplierId, o]));
    return rows.map((s) => ({
      ...s,
      balance: (bal.get(s.id) ?? D(0)).toFixed(2),
      overdueAmount: od.get(s.id)?.amount.toFixed(2) ?? '0.00',
      overdueInvoices: Number(od.get(s.id)?.count ?? 0),
    }));
  }

  async get(id: string) {
    const s = await this.prisma.supplier.findUnique({ where: { id } });
    if (!s) throw notFound('المورد');
    const bal = await this.balances([id]);
    const [purchases] = await this.prisma.$queryRaw<{ total: Prisma.Decimal | null; returned: Prisma.Decimal | null; paid: Prisma.Decimal | null; count: bigint }[]>`
      SELECT SUM("receivedTotal") AS total, SUM("returnedTotal") AS returned, SUM("paidTotal") AS paid, COUNT(*)::bigint AS count
      FROM purchase_invoices WHERE "supplierId" = ${id}::uuid AND status <> 'CANCELLED'`;
    const [payments, refunds] = await Promise.all([
      this.prisma.supplierPayment.aggregate({ where: { supplierId: id, kind: 'PAYMENT' }, _sum: { amount: true } }),
      this.prisma.supplierPayment.aggregate({ where: { supplierId: id, kind: 'REFUND' }, _sum: { amount: true } }),
    ]);
    return {
      ...s,
      balance: (bal.get(id) ?? D(0)).toFixed(2),
      totals: {
        purchases: (purchases?.total ?? D(0)).toFixed(2),
        returns: (purchases?.returned ?? D(0)).toFixed(2),
        payments: (payments._sum.amount ?? D(0)).toFixed(2),
        refunds: (refunds._sum.amount ?? D(0)).toFixed(2),
        invoices: Number(purchases?.count ?? 0),
      },
    };
  }

  async create(user: AuthUser, ctx: AuditContext, input: z.infer<typeof supplierSchema>) {
    const phone = input.phone ? normalizeEgyptPhone(input.phone) ?? input.phone : null;
    const opening = toMoney(input.openingBalance);
    const id = await this.prisma.$transaction(async (tx) => {
      if (phone && (await tx.supplier.findFirst({ where: { phone, status: { not: 'ARCHIVED' } } }))) {
        throw conflict('PHONE_TAKEN', 'يوجد مورد بنفس رقم الهاتف', { fields: { phone: 'يوجد مورد بنفس رقم الهاتف' } });
      }
      const code = Number((await nextSequence(tx, 'SUPPLIER', { padding: 0, start: 1 })).value);
      const s = await tx.supplier.create({
        data: {
          code,
          name: input.name,
          companyName: input.companyName,
          phone,
          email: input.email ?? null,
          address: input.address,
          paymentTermsDays: input.paymentTermsDays ?? null,
          notes: input.notes,
          openingBalance: D(opening.toFixed(2)),
        },
      });
      if (!opening.isZero()) {
        // Opening payable: Dr opening balances / Cr suppliers (reversed when the supplier owes us).
        const amt = opening.abs();
        await postJournal(tx, {
          refType: 'SUPPLIER_OPENING',
          refId: s.id,
          memo: `رصيد افتتاحي للمورد ${s.name}`,
          createdById: user.id,
          lines: opening.greaterThan(0)
            ? [
                { account: ACCOUNTS.OPENING_BALANCES, debit: amt },
                { account: ACCOUNTS.SUPPLIERS, credit: amt, supplierId: s.id },
              ]
            : [
                { account: ACCOUNTS.SUPPLIERS, debit: amt, supplierId: s.id },
                { account: ACCOUNTS.OPENING_BALANCES, credit: amt },
              ],
        });
      }
      await this.audit.record(tx, ctx, { action: 'supplier.create', entityType: 'Supplier', entityId: s.id, after: input });
      return s.id;
    });
    return this.get(id);
  }

  async update(ctx: AuditContext, id: string, input: z.infer<typeof updateSupplierSchema>) {
    await this.prisma.$transaction(async (tx) => {
      const before = await tx.supplier.findUnique({ where: { id } });
      if (!before) throw notFound('المورد');
      const phone = input.phone === undefined ? undefined : input.phone ? normalizeEgyptPhone(input.phone) ?? input.phone : null;
      if (phone && (await tx.supplier.findFirst({ where: { phone, id: { not: id }, status: { not: 'ARCHIVED' } } }))) {
        throw conflict('PHONE_TAKEN', 'يوجد مورد بنفس رقم الهاتف', { fields: { phone: 'يوجد مورد بنفس رقم الهاتف' } });
      }
      await tx.supplier.update({ where: { id }, data: { ...input, phone } });
      await this.audit.record(tx, ctx, { action: 'supplier.update', entityType: 'Supplier', entityId: id, before, after: input });
    });
    return this.get(id);
  }

  /**
   * Supplier statement (R16) straight from the ledger: every purchase receipt, return, payment and opening balance,
   * with a running balance.
   */
  async statement(id: string, from?: Date, to?: Date) {
    await this.get(id);
    const before = from
      ? await this.prisma.$queryRaw<{ b: Prisma.Decimal | null }[]>`
          SELECT SUM(l.credit - l.debit) AS b FROM journal_lines l
          JOIN ledger_accounts a ON a.id = l."ledgerAccountId" JOIN journal_entries e ON e.id = l."entryId"
          WHERE a.code = ${ACCOUNTS.SUPPLIERS} AND l."supplierId" = ${id}::uuid AND e."entryDate" < ${from}::date`
      : [{ b: D(0) }];
    const rows = await this.prisma.$queryRaw<
      { entryId: string; number: string; entryDate: Date; createdAt: Date; refType: string; refId: string; memo: string | null; debit: Prisma.Decimal; credit: Prisma.Decimal }[]
    >`
      SELECT e.id AS "entryId", e.number, e."entryDate", e."createdAt", e."refType", e."refId", e.memo, l.debit, l.credit
      FROM journal_lines l
      JOIN ledger_accounts a ON a.id = l."ledgerAccountId"
      JOIN journal_entries e ON e.id = l."entryId"
      WHERE a.code = ${ACCOUNTS.SUPPLIERS} AND l."supplierId" = ${id}::uuid
        ${from ? Prisma.sql`AND e."entryDate" >= ${from}::date` : Prisma.empty}
        ${to ? Prisma.sql`AND e."entryDate" <= ${to}::date` : Prisma.empty}
      ORDER BY e."entryDate", e."createdAt"`;
    let running = before[0]?.b ?? D(0);
    const opening = running;
    const lines = rows.map((r) => {
      running = running.plus(r.credit).minus(r.debit);
      return { ...r, debit: r.debit.toFixed(2), credit: r.credit.toFixed(2), balance: running.toFixed(2) };
    });
    return { opening: opening.toFixed(2), closing: running.toFixed(2), lines };
  }

  /**
   * Payment to a supplier from a cash box / bank (R16, R19): Dr Suppliers / Cr cash, cash box balance reduced,
   * optionally applied to one purchase invoice. All in one transaction.
   */
  async pay(user: AuthUser, ctx: AuditContext, supplierId: string, input: z.infer<typeof paymentSchema>) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'supplier-balance:' + supplierId}))`;
      const supplier = await tx.supplier.findUnique({ where: { id: supplierId } });
      if (!supplier) throw notFound('المورد');
      const amount = D(toMoney(input.amount).toFixed(2));
      const account = await tx.financialAccount.findUnique({ where: { id: input.accountId }, include: { branch: true } });
      if (!account || account.status !== 'ACTIVE') throw notFound('الخزنة');
      if (account.branchId) assertBranchAccess(user, account.branchId);

      if (input.purchaseId) {
        // Row lock so two payments cannot both pass the "remaining" check.
        const [inv] = await tx.$queryRaw<{ supplierId: string; status: string; grandTotal: Prisma.Decimal; returnedTotal: Prisma.Decimal; paidTotal: Prisma.Decimal }[]>`
          SELECT "supplierId", status, "grandTotal", "returnedTotal", "paidTotal" FROM purchase_invoices WHERE id = ${input.purchaseId}::uuid FOR UPDATE`;
        if (!inv || inv.supplierId !== supplierId) throw notFound('فاتورة الشراء');
        if (inv.status === 'CANCELLED') throw conflict('PURCHASE_CANCELLED', 'الفاتورة ملغاة');
        const remaining = inv.grandTotal.minus(inv.returnedTotal).minus(inv.paidTotal);
        if (amount.greaterThan(remaining)) {
          throw new AppError('OVERPAYMENT', `المتبقي على الفاتورة ${remaining.toFixed(2)} فقط`, HttpStatus.CONFLICT, { remaining: remaining.toFixed(2) });
        }
        await tx.purchaseInvoice.update({ where: { id: input.purchaseId }, data: { paidTotal: { increment: amount } } });
      }

      const branchCode = account.branch?.code ?? (await tx.branch.findFirstOrThrow({ orderBy: { createdAt: 'asc' } })).code;
      const number = (await branchDocument(tx, 'SPY', branchCode)).formatted;
      const paymentId = crypto.randomUUID();
      const journalEntryId = await postJournal(tx, {
        branchId: account.branchId,
        refType: 'SUPPLIER_PAYMENT',
        refId: paymentId,
        memo: `${number} — دفعة للمورد ${supplier.name}`,
        createdById: user.id,
        lines: [
          { account: ACCOUNTS.SUPPLIERS, debit: amount, supplierId },
          { account: await ledgerCodeOf(tx, account.id), credit: amount },
        ],
      });
      await moveMoney(tx, {
        accountId: account.id,
        amount: amount.negated(),
        type: 'SUPPLIER_PAYMENT',
        refType: 'SUPPLIER_PAYMENT',
        refId: paymentId,
        journalEntryId,
        description: `${number} — ${supplier.name}`,
        userId: user.id,
      });
      const p = await tx.supplierPayment.create({
        data: {
          id: paymentId,
          number,
          supplierId,
          purchaseId: input.purchaseId ?? null,
          accountId: account.id,
          amount,
          reference: input.reference,
          notes: input.notes,
          journalEntryId,
          createdById: user.id,
        },
      });
      await this.audit.record(tx, { ...ctx, branchId: account.branchId }, {
        action: 'supplier.payment',
        entityType: 'SupplierPayment',
        entityId: p.id,
        after: { number, supplier: supplier.name, amount: amount.toFixed(2), purchaseId: input.purchaseId ?? null, account: account.name },
      });
      return { id: p.id, number, amount: amount.toFixed(2) };
    });
  }

  /**
   * Cash refund from a supplier who owes us (negative balance, e.g. after a purchase return):
   * Dr cash / Cr Suppliers, the cash box goes up. Never more than what the supplier owes.
   */
  async refund(user: AuthUser, ctx: AuditContext, supplierId: string, input: z.infer<typeof refundSchema>) {
    return this.prisma.$transaction(async (tx) => {
      // Two refunds for the same supplier wait for each other, so both cannot pass the "owes us" check.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'supplier-balance:' + supplierId}))`;
      const supplier = await tx.supplier.findUnique({ where: { id: supplierId } });
      if (!supplier) throw notFound('المورد');
      const amount = D(toMoney(input.amount).toFixed(2));
      const account = await tx.financialAccount.findUnique({ where: { id: input.accountId }, include: { branch: true } });
      if (!account || account.status !== 'ACTIVE') throw notFound('الخزنة');
      if (account.branchId) assertBranchAccess(user, account.branchId);
      const [row] = await tx.$queryRaw<{ balance: Prisma.Decimal | null }[]>`
        SELECT SUM(l.credit - l.debit) AS balance FROM journal_lines l JOIN ledger_accounts a ON a.id = l."ledgerAccountId"
        WHERE a.code = ${ACCOUNTS.SUPPLIERS} AND l."supplierId" = ${supplierId}::uuid`;
      const owesUs = (row?.balance ?? D(0)).negated();
      if (owesUs.lessThanOrEqualTo(0)) throw conflict('NOTHING_TO_REFUND', 'المورد مش عليه فلوس لينا');
      if (amount.greaterThan(owesUs)) throw new AppError('OVER_REFUND', `المورد عليه ${owesUs.toFixed(2)} بس`, HttpStatus.CONFLICT, { owesUs: owesUs.toFixed(2) });

      const branchCode = account.branch?.code ?? (await tx.branch.findFirstOrThrow({ orderBy: { createdAt: 'asc' } })).code;
      const number = (await branchDocument(tx, 'SRF', branchCode)).formatted;
      const id = crypto.randomUUID();
      const journalEntryId = await postJournal(tx, {
        branchId: account.branchId,
        refType: 'SUPPLIER_REFUND',
        refId: id,
        memo: `${number} — استرداد من المورد ${supplier.name}`,
        createdById: user.id,
        lines: [
          { account: await ledgerCodeOf(tx, account.id), debit: amount },
          { account: ACCOUNTS.SUPPLIERS, credit: amount, supplierId },
        ],
      });
      await moveMoney(tx, { accountId: account.id, amount, type: 'SUPPLIER_REFUND', refType: 'SUPPLIER_REFUND', refId: id, journalEntryId, description: `${number} — ${supplier.name}`, userId: user.id });
      await tx.supplierPayment.create({
        data: { id, number, kind: 'REFUND', supplierId, accountId: account.id, amount, reference: input.reference, notes: input.notes, journalEntryId, createdById: user.id },
      });
      await this.audit.record(tx, { ...ctx, branchId: account.branchId }, {
        action: 'supplier.refund',
        entityType: 'SupplierPayment',
        entityId: id,
        after: { number, supplier: supplier.name, amount: amount.toFixed(2), account: account.name },
      });
      return { id, number, amount: amount.toFixed(2) };
    });
  }

  payments(supplierId: string) {
    return this.prisma.supplierPayment.findMany({
      where: { supplierId },
      orderBy: { paidAt: 'desc' },
      take: 200,
      include: { account: { select: { name: true } }, purchase: { select: { number: true } } },
    });
  }
}
