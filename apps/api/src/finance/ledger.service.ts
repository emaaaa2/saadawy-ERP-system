import { randomUUID } from 'node:crypto';
import { Body, Controller, Get, HttpStatus, Injectable, Param, Post, Query, Req } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { money as toMoney, sum } from '@saadawy/shared';
import { z } from 'zod';
import { AuditContext, AuditService } from '../audit/audit.service';
import { AppRequest, AuthUser } from '../auth/auth.types';
import { auditCtx, CurrentUser, RequirePermission } from '../auth/decorators';
import { AppError } from '../common/errors';
import { conflict, notFound, parse, uuid } from '../common/validation';
import { PrismaService } from '../prisma/prisma.service';
import { ACCOUNTS, postJournal } from './ledger';

const D = (v: { toString(): string } | string | number) => new Prisma.Decimal(v.toString());
const money = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d+(\.\d{1,2})?$/.test(v), 'مبلغ غير صحيح');

/**
 * Accounts a manual journal entry may never touch (R19: balances are never edited directly):
 * cash boxes / banks (their running balance must equal the ledger), stock (must equal quantities × cost),
 * goods with carriers and the exchange clearing account (driven only by their documents).
 */
const PROTECTED_CODES = new Set<string>([ACCOUNTS.INVENTORY, ACCOUNTS.GOODS_WITH_CARRIERS, ACCOUNTS.EXCHANGE_CLEARING]);

export const manualEntrySchema = z.object({
  date: z.coerce.date(),
  memo: z.string().trim().min(5, 'اكتب بيان القيد وسببه').max(500),
  lines: z
    .array(
      z.object({
        ledgerAccountId: z.string().uuid(),
        debit: money.default('0'),
        credit: money.default('0'),
        supplierId: z.string().uuid().optional().nullable(),
        memo: z.string().trim().max(200).optional().nullable(),
      }),
    )
    .min(2, 'القيد يحتاج سطرين على الأقل')
    .max(50),
});

@Injectable()
export class LedgerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Chart of accounts with balances (parents roll up their children). Debit-natured: assets & expenses. */
  async chart(to?: Date) {
    const accounts = await this.prisma.ledgerAccount.findMany({ orderBy: { code: 'asc' }, include: { financialAccounts: { select: { id: true } } } });
    const rows = await this.prisma.$queryRaw<{ id: string; d: Prisma.Decimal; c: Prisma.Decimal }[]>`
      SELECT l."ledgerAccountId" AS id, SUM(l.debit) AS d, SUM(l.credit) AS c
      FROM journal_lines l JOIN journal_entries e ON e.id = l."entryId"
      ${to ? Prisma.sql`WHERE e."entryDate" <= ${to}::date` : Prisma.empty}
      GROUP BY l."ledgerAccountId"`;
    const own = new Map(rows.map((r) => [r.id, { d: r.d, c: r.c }]));
    const children = new Map<string | null, typeof accounts>();
    for (const a of accounts) children.set(a.parentId, [...(children.get(a.parentId) ?? []), a]);
    const totals = new Map<string, { d: Prisma.Decimal; c: Prisma.Decimal }>();
    const roll = (id: string): { d: Prisma.Decimal; c: Prisma.Decimal } => {
      const o = own.get(id) ?? { d: D(0), c: D(0) };
      const t = (children.get(id) ?? []).reduce((acc, ch) => {
        const x = roll(ch.id);
        return { d: acc.d.plus(x.d), c: acc.c.plus(x.c) };
      }, o);
      totals.set(id, t);
      return t;
    };
    for (const r of children.get(null) ?? []) roll(r.id);
    return accounts.map((a) => {
      const t = totals.get(a.id) ?? { d: D(0), c: D(0) };
      const debitNature = a.type === 'ASSET' || a.type === 'EXPENSE';
      return {
        id: a.id,
        code: a.code,
        nameAr: a.nameAr,
        nameEn: a.nameEn,
        type: a.type,
        parentId: a.parentId,
        isSystem: a.isSystem,
        isGroup: (children.get(a.id) ?? []).length > 0,
        isCash: a.financialAccounts.length > 0,
        debit: t.d.toFixed(2),
        credit: t.c.toFixed(2),
        balance: (debitNature ? t.d.minus(t.c) : t.c.minus(t.d)).toFixed(2),
      };
    });
  }

  /** New sub-account under any account (type inherited; code = next number under the parent). */
  async createAccount(ctx: AuditContext, input: { parentId: string; nameAr: string; nameEn?: string | null }) {
    return this.prisma.$transaction(async (tx) => {
      const parent = await tx.ledgerAccount.findUnique({ where: { id: input.parentId }, include: { children: { select: { code: true } }, financialAccounts: true } });
      if (!parent) throw notFound('الحساب الرئيسي');
      // Cash & bank sub-accounts are created only with their treasury account (1101+), never as bare ledger rows.
      if (parent.financialAccounts.length || PROTECTED_CODES.has(parent.code) || parent.code === ACCOUNTS.CASH_AND_BANKS) throw conflict('PROTECTED_ACCOUNT', 'لا يمكن إضافة حساب فرعي تحت هذا الحساب');
      const used = await tx.journalLine.count({ where: { ledgerAccountId: parent.id } });
      if (used && !parent.children.length) throw conflict('ACCOUNT_HAS_ENTRIES', 'الحساب عليه قيود؛ لا يمكن تحويله لحساب رئيسي');
      // 5300 → 5301, 5302 …; codes stay numeric and sorted under their parent.
      const next = Math.max(Number(parent.code), ...parent.children.map((c) => Number(c.code)).filter((n) => !Number.isNaN(n))) + 1;
      let code = String(next);
      // Keep codes unique even if the numbering of a sibling branch already uses it.
      while (await tx.ledgerAccount.findUnique({ where: { code } })) code = `${code}1`;
      const a = await tx.ledgerAccount.create({ data: { code, nameAr: input.nameAr, nameEn: input.nameEn ?? input.nameAr, type: parent.type, parentId: parent.id } });
      await this.audit.record(tx, ctx, { action: 'ledger_account.create', entityType: 'LedgerAccount', entityId: a.id, after: { code, ...input } });
      return a;
    });
  }

  async entries(f: { accountId?: string; refType?: string; from?: Date; to?: Date; page: number; pageSize: number }) {
    const where: Prisma.JournalEntryWhereInput = {
      ...(f.accountId ? { lines: { some: { ledgerAccountId: f.accountId } } } : {}),
      ...(f.refType ? { refType: f.refType } : {}),
      ...(f.from || f.to ? { entryDate: { ...(f.from ? { gte: f.from } : {}), ...(f.to ? { lte: f.to } : {}) } } : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.journalEntry.count({ where }),
      this.prisma.journalEntry.findMany({
        where,
        orderBy: [{ entryDate: 'desc' }, { createdAt: 'desc' }],
        skip: (f.page - 1) * f.pageSize,
        take: f.pageSize,
        include: { lines: { include: { ledgerAccount: { select: { code: true, nameAr: true, nameEn: true } } } }, reversedBy: { select: { id: true, number: true } } },
      }),
    ]);
    const users = new Map((await this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.createdById))] } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
    return {
      total,
      page: f.page,
      pageSize: f.pageSize,
      items: rows.map((e) => ({
        ...e,
        createdByName: users.get(e.createdById) ?? null,
        total: sum(e.lines.map((l) => toMoney(l.debit.toString()))).toFixed(2),
        lines: e.lines.map((l) => ({ ...l, debit: l.debit.toFixed(2), credit: l.credit.toFixed(2) })),
      })),
    };
  }

  /** Manual correcting entry (R11 "حركة تصحيحية موثقة"), balanced and limited to non-protected leaf accounts. */
  async manual(user: AuthUser, ctx: AuditContext, input: z.infer<typeof manualEntrySchema>) {
    return this.prisma.$transaction(async (tx) => {
      const ids = [...new Set(input.lines.map((l) => l.ledgerAccountId))];
      const accounts = await tx.ledgerAccount.findMany({ where: { id: { in: ids } }, include: { financialAccounts: { select: { id: true } }, children: { select: { id: true } } } });
      const byId = new Map(accounts.map((a) => [a.id, a]));
      for (const [n, l] of input.lines.entries()) {
        const a = byId.get(l.ledgerAccountId);
        if (!a || !a.isActive) throw new AppError('VALIDATION_FAILED', `الحساب في السطر ${n + 1} غير موجود`, HttpStatus.UNPROCESSABLE_ENTITY);
        if (a.children.length) throw new AppError('GROUP_ACCOUNT', `"${a.nameAr}" حساب رئيسي؛ اختر حسابًا فرعيًا`, HttpStatus.UNPROCESSABLE_ENTITY);
        if (a.financialAccounts.length || PROTECTED_CODES.has(a.code)) {
          throw new AppError('PROTECTED_ACCOUNT', `"${a.nameAr}" يتغير فقط من خلال مستنداته (خزن/مخزون)؛ استخدم السند أو التسوية المناسبة`, HttpStatus.UNPROCESSABLE_ENTITY);
        }
        const d = toMoney(l.debit);
        const c = toMoney(l.credit);
        if (d.isZero() === c.isZero()) throw new AppError('VALIDATION_FAILED', `السطر ${n + 1}: اكتب مدينًا أو دائنًا (واحدًا فقط)`, HttpStatus.UNPROCESSABLE_ENTITY);
        if (a.code === ACCOUNTS.SUPPLIERS && !l.supplierId) throw new AppError('VALIDATION_FAILED', `السطر ${n + 1}: حدد المورد`, HttpStatus.UNPROCESSABLE_ENTITY);
      }
      const debit = sum(input.lines.map((l) => toMoney(l.debit)));
      const credit = sum(input.lines.map((l) => toMoney(l.credit)));
      if (!debit.equals(credit)) {
        throw new AppError('UNBALANCED_ENTRY', `القيد غير متزن: مدين ${debit.toFixed(2)} ≠ دائن ${credit.toFixed(2)}`, HttpStatus.UNPROCESSABLE_ENTITY);
      }
      const refId = randomUUID();
      const entryId = await postJournal(tx, {
        date: input.date,
        refType: 'MANUAL',
        refId,
        memo: input.memo,
        createdById: user.id,
        lines: input.lines.map((l) => ({ account: byId.get(l.ledgerAccountId)!.code, debit: l.debit, credit: l.credit, supplierId: l.supplierId ?? undefined, memo: l.memo ?? undefined })),
      });
      const entry = await tx.journalEntry.findUniqueOrThrow({ where: { id: entryId! } });
      await this.audit.record(tx, ctx, { action: 'journal.manual', entityType: 'JournalEntry', entityId: entryId, after: { number: entry.number, memo: input.memo, total: debit.toFixed(2), lines: input.lines } });
      return { id: entryId, number: entry.number };
    });
  }

  /** Reverse a manual entry (never edit it). System entries are reversed by their own documents (returns, cancels…). */
  async reverse(user: AuthUser, ctx: AuditContext, id: string, reason: string) {
    return this.prisma.$transaction(async (tx) => {
      const e = await tx.journalEntry.findUnique({ where: { id }, include: { lines: { include: { ledgerAccount: true } }, reversedBy: true } });
      if (!e) throw notFound('القيد');
      if (e.refType !== 'MANUAL') throw conflict('NOT_MANUAL', 'هذا القيد ناتج عن مستند؛ يُعكس من خلال المستند نفسه (مرتجع/إلغاء/تسوية)');
      if (e.reversedBy) throw conflict('ALREADY_REVERSED', `القيد معكوس بالفعل بالقيد ${e.reversedBy.number}`);
      if (e.reversesId) throw conflict('IS_REVERSAL', 'لا يمكن عكس قيد عكسي');
      const entryId = await postJournal(tx, {
        // Same date as the wrong entry: no period report ever shows the mistake without its correction.
        date: e.entryDate,
        refType: 'MANUAL',
        refId: e.refId,
        memo: `عكس ${e.number}: ${reason}`,
        createdById: user.id,
        lines: e.lines.map((l) => ({ account: l.ledgerAccount.code, debit: l.credit, credit: l.debit, supplierId: l.supplierId ?? undefined })),
      });
      // reversesId lives on the new entry; journal_entries rows themselves are not append-only-protected.
      await tx.journalEntry.update({ where: { id: entryId! }, data: { reversesId: e.id } });
      const created = await tx.journalEntry.findUniqueOrThrow({ where: { id: entryId! } });
      await this.audit.record(tx, ctx, { action: 'journal.reverse', entityType: 'JournalEntry', entityId: e.id, after: { reversal: created.number }, reason });
      return { id: entryId, number: created.number };
    });
  }

  /** Trial balance (R19/R24): opening, period movement and closing per leaf account; must always balance. */
  async trialBalance(from?: Date, to?: Date) {
    const accounts = await this.prisma.ledgerAccount.findMany({ orderBy: { code: 'asc' }, include: { children: { select: { id: true } } } });
    const rows = await this.prisma.$queryRaw<{ id: string; od: Prisma.Decimal | null; oc: Prisma.Decimal | null; pd: Prisma.Decimal | null; pc: Prisma.Decimal | null }[]>`
      SELECT l."ledgerAccountId" AS id,
        SUM(l.debit)  FILTER (WHERE ${from ?? null}::date IS NOT NULL AND e."entryDate" < ${from ?? null}::date) AS od,
        SUM(l.credit) FILTER (WHERE ${from ?? null}::date IS NOT NULL AND e."entryDate" < ${from ?? null}::date) AS oc,
        SUM(l.debit)  FILTER (WHERE (${from ?? null}::date IS NULL OR e."entryDate" >= ${from ?? null}::date)) AS pd,
        SUM(l.credit) FILTER (WHERE (${from ?? null}::date IS NULL OR e."entryDate" >= ${from ?? null}::date)) AS pc
      FROM journal_lines l JOIN journal_entries e ON e.id = l."entryId"
      ${to ? Prisma.sql`WHERE e."entryDate" <= ${to}::date` : Prisma.empty}
      GROUP BY l."ledgerAccountId"`;
    const by = new Map(rows.map((r) => [r.id, r]));
    const lines = accounts
      .filter((a) => a.children.length === 0 && by.has(a.id))
      .map((a) => {
        const r = by.get(a.id)!;
        const od = r.od ?? D(0);
        const oc = r.oc ?? D(0);
        const pd = r.pd ?? D(0);
        const pc = r.pc ?? D(0);
        const close = od.plus(pd).minus(oc).minus(pc);
        return {
          id: a.id,
          code: a.code,
          nameAr: a.nameAr,
          nameEn: a.nameEn,
          type: a.type,
          openingDebit: (od.minus(oc).greaterThan(0) ? od.minus(oc) : D(0)).toFixed(2),
          openingCredit: (oc.minus(od).greaterThan(0) ? oc.minus(od) : D(0)).toFixed(2),
          periodDebit: pd.toFixed(2),
          periodCredit: pc.toFixed(2),
          closingDebit: (close.greaterThan(0) ? close : D(0)).toFixed(2),
          closingCredit: (close.lessThan(0) ? close.abs() : D(0)).toFixed(2),
        };
      });
    const total = (k: keyof (typeof lines)[number]) => lines.reduce((a, l) => a.plus(D(l[k] as string)), D(0)).toFixed(2);
    const totals = {
      openingDebit: total('openingDebit'),
      openingCredit: total('openingCredit'),
      periodDebit: total('periodDebit'),
      periodCredit: total('periodCredit'),
      closingDebit: total('closingDebit'),
      closingCredit: total('closingCredit'),
    };
    return { from: from ?? null, to: to ?? null, lines, totals, balanced: totals.closingDebit === totals.closingCredit && totals.periodDebit === totals.periodCredit };
  }

  /** Simple income statement for a period: sales − returns − COGS = gross profit; − expenses + other income = net. */
  async incomeStatement(from?: Date, to?: Date) {
    const rows = await this.prisma.$queryRaw<{ code: string; nameAr: string; nameEn: string; type: string; d: Prisma.Decimal; c: Prisma.Decimal }[]>`
      SELECT a.code, a."nameAr", a."nameEn", a.type::text, SUM(l.debit) AS d, SUM(l.credit) AS c
      FROM journal_lines l JOIN journal_entries e ON e.id = l."entryId" JOIN ledger_accounts a ON a.id = l."ledgerAccountId"
      WHERE a.type IN ('REVENUE', 'EXPENSE')
        ${from ? Prisma.sql`AND e."entryDate" >= ${from}::date` : Prisma.empty}
        ${to ? Prisma.sql`AND e."entryDate" <= ${to}::date` : Prisma.empty}
      GROUP BY a.code, a."nameAr", a."nameEn", a.type ORDER BY a.code`;
    const val = (code: string) => {
      const r = rows.find((x) => x.code === code);
      if (!r) return D(0);
      return r.type === 'REVENUE' ? r.c.minus(r.d) : r.d.minus(r.c);
    };
    const sales = val(ACCOUNTS.SALES);
    const returns = rows.find((x) => x.code === ACCOUNTS.SALES_RETURNS) ? D(rows.find((x) => x.code === ACCOUNTS.SALES_RETURNS)!.d).minus(rows.find((x) => x.code === ACCOUNTS.SALES_RETURNS)!.c) : D(0);
    const shippingRevenue = val(ACCOUNTS.SHIPPING_REVENUE);
    const netSales = sales.minus(returns).plus(shippingRevenue);
    const cogs = val(ACCOUNTS.COGS);
    const gross = netSales.minus(cogs);
    const otherIncomeCodes = [ACCOUNTS.OTHER_INCOME, ACCOUNTS.STOCK_GAINS, ACCOUNTS.SHIFT_OVERAGE];
    const otherIncome = otherIncomeCodes.map((c) => ({ code: c, row: rows.find((x) => x.code === c), value: val(c) })).filter((x) => !x.value.isZero());
    const expenseRows = rows.filter((r) => r.type === 'EXPENSE' && r.code !== ACCOUNTS.COGS).map((r) => ({ code: r.code, nameAr: r.nameAr, nameEn: r.nameEn, value: r.d.minus(r.c) })).filter((x) => !x.value.isZero());
    const expenses = expenseRows.reduce((a, r) => a.plus(r.value), D(0));
    const other = otherIncome.reduce((a, r) => a.plus(r.value), D(0));
    const net = gross.plus(other).minus(expenses);
    return {
      from: from ?? null,
      to: to ?? null,
      sales: sales.toFixed(2),
      returns: returns.toFixed(2),
      shippingRevenue: shippingRevenue.toFixed(2),
      netSales: netSales.toFixed(2),
      cogs: cogs.toFixed(2),
      grossProfit: gross.toFixed(2),
      grossMarginPercent: netSales.isZero() ? null : gross.times(100).dividedBy(netSales).toFixed(1),
      otherIncome: otherIncome.map((o) => ({ code: o.code, nameAr: o.row?.nameAr, nameEn: o.row?.nameEn, value: o.value.toFixed(2) })),
      expenses: expenseRows.map((r) => ({ ...r, value: r.value.toFixed(2) })),
      totalExpenses: expenses.toFixed(2),
      netProfit: net.toFixed(2),
    };
  }
}

const period = z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() });

@Controller('ledger')
export class LedgerController {
  constructor(private readonly ledger: LedgerService) {}

  @Get('accounts')
  @RequirePermission('finance.ledger.view')
  chart(@Query('to') to?: string) {
    return this.ledger.chart(to ? parse(z.coerce.date(), to) : undefined);
  }

  @Post('accounts')
  @RequirePermission('finance.accounts.manage')
  createAccount(@Body() body: unknown, @Req() req: AppRequest) {
    return this.ledger.createAccount(auditCtx(req), parse(z.object({ parentId: z.string().uuid(), nameAr: z.string().trim().min(2).max(100), nameEn: z.string().trim().max(100).optional().nullable() }), body));
  }

  @Get('entries')
  @RequirePermission('finance.ledger.view')
  entries(@Query() query: unknown) {
    const q = parse(
      period.extend({ accountId: z.string().uuid().optional(), refType: z.string().max(40).optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) }),
      query,
    );
    return this.ledger.entries(q);
  }

  @Post('entries')
  @RequirePermission('finance.accounts.manage', 'finance.ledger.view')
  manual(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.ledger.manual(user, auditCtx(req), parse(manualEntrySchema, body));
  }

  @Post('entries/:id/reverse')
  @RequirePermission('finance.accounts.manage', 'finance.ledger.view')
  reverse(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.ledger.reverse(user, auditCtx(req), parse(uuid, id), parse(z.object({ reason: z.string().trim().min(3, 'اكتب سبب العكس').max(300) }), body).reason);
  }

  @Get('trial-balance')
  @RequirePermission('finance.ledger.view')
  trialBalance(@Query() query: unknown) {
    const q = parse(period, query);
    return this.ledger.trialBalance(q.from, q.to);
  }

  @Get('income-statement')
  @RequirePermission('finance.ledger.view', 'reports.view_profit')
  income(@Query() query: unknown) {
    const q = parse(period, query);
    return this.ledger.incomeStatement(q.from, q.to);
  }
}
