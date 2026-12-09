import { randomUUID } from 'node:crypto';
import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Injectable, Param, Post, Query, Req } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { money, sum } from '@saadawy/shared';
import { z } from 'zod';
import { AuditContext, AuditService } from '../audit/audit.service';
import { assertBranchAccess } from '../auth/auth.guard';
import { AppRequest, AuthUser } from '../auth/auth.types';
import { auditCtx, CurrentUser, RequirePermission } from '../auth/decorators';
import { AppError } from '../common/errors';
import { branchDocument } from '../common/sequences';
import { conflict, notFound, parse, uuid } from '../common/validation';
import { ledgerCodeOf, moveMoney } from '../finance/cash';
import { ACCOUNTS, postJournal } from '../finance/ledger';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { cairoInstant } from './employees.service';
import { computePay, employedDays, monthRange, PayrollResult, PayrollRules } from './payroll.formula';

type Tx = Prisma.TransactionClient;

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'الشهر بصيغة YYYY-MM');
const amount = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d+(\.\d{1,2})?$/.test(v) && Number(v) > 0, 'المبلغ يجب أن يكون أكبر من صفر');

export const adjustmentSchema = z
  .object({
    employeeId: z.string().uuid(),
    type: z.enum(['ALLOWANCE', 'BONUS', 'COMMISSION', 'OVERTIME', 'PENALTY', 'ADVANCE', 'DEDUCTION', 'OTHER_ADDITION']),
    amount,
    effectiveMonth: month,
    reason: z.string().trim().min(3, 'اكتب السبب').max(300),
    /** Advances only: the cash box the money is paid from now. */
    accountId: z.string().uuid().optional().nullable(),
  })
  .refine((a) => a.type !== 'ADVANCE' || !!a.accountId, { message: 'اختر الخزنة التي تُصرف منها السلفة', path: ['accountId'] });

export const listAdjustmentsSchema = z.object({ employeeId: z.string().uuid().optional(), month: month.optional(), branchId: z.string().uuid().optional() });
export const runSchema = z.object({ month, branchId: z.string().uuid() });
export const paySchema = z.object({ accountId: z.string().uuid(), lineIds: z.array(z.string().uuid()).min(1).max(500).optional() });

/** Order-independent JSON (JSONB stores object keys in its own order). */
const canon = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canon).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(',')}}` : JSON.stringify(v);
const sameItems = (stored: unknown, fresh: PayrollResult) => canon((stored as PayrollResult | undefined)?.items) === canon(fresh.items);

const nextMonth = (m: string) => {
  const [y, mm] = m.split('-').map(Number) as [number, number];
  return mm === 12 ? `${y + 1}-01` : `${y}-${String(mm + 1).padStart(2, '0')}`;
};

@Injectable()
export class PayrollService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
  ) {}

  private async assertMonthOpen(tx: Tx, branchId: string, m: string) {
    const run = await tx.payrollRun.findUnique({ where: { month_branchId: { month: m, branchId } } });
    if (run && run.status !== 'DRAFT') throw conflict('PAYROLL_CLOSED', `مرتبات شهر ${m} معتمدة؛ سجّل التعديل على الشهر التالي`);
  }

  // ── adjustments: allowances, bonuses, penalties, advances … ──

  async createAdjustment(user: AuthUser, ctx: AuditContext, input: z.infer<typeof adjustmentSchema>) {
    const id = await this.prisma.$transaction(async (tx) => {
      const e = await tx.employee.findUnique({ where: { id: input.employeeId } });
      if (!e) throw notFound('الموظف');
      assertBranchAccess(user, e.branchId);
      await this.assertMonthOpen(tx, e.branchId, input.effectiveMonth);
      const value = new Prisma.Decimal(money(input.amount).toFixed(2));
      const adj = await tx.payrollAdjustment.create({
        data: { id: randomUUID(), employeeId: e.id, type: input.type, amount: value, effectiveMonth: input.effectiveMonth, reason: input.reason, accountId: input.type === 'ADVANCE' ? input.accountId! : null, createdById: user.id },
      });
      if (input.type === 'ADVANCE') {
        // The money leaves the cash box now and is owed by the employee until the payroll deducts it.
        const account = await tx.financialAccount.findUnique({ where: { id: input.accountId! } });
        if (!account || account.status !== 'ACTIVE') throw notFound('الخزنة');
        if (account.branchId) assertBranchAccess(user, account.branchId);
        const memo = `سلفة ${e.name} (${e.code}) — ${input.reason}`;
        const journalEntryId = await postJournal(tx, {
          branchId: e.branchId,
          refType: 'PAYROLL_ADVANCE',
          refId: adj.id,
          memo,
          createdById: user.id,
          lines: [
            { account: ACCOUNTS.EMPLOYEE_ADVANCES, debit: value, employeeId: e.id },
            { account: await ledgerCodeOf(tx, account.id), credit: value },
          ],
        });
        await moveMoney(tx, { accountId: account.id, amount: value.negated(), type: 'PAYROLL', refType: 'PAYROLL_ADVANCE', refId: adj.id, journalEntryId, description: memo, userId: user.id });
        await tx.payrollAdjustment.update({ where: { id: adj.id }, data: { journalEntryId } });
      }
      await this.audit.record(tx, { ...ctx, branchId: e.branchId }, { action: 'payroll_adjustment.create', entityType: 'PayrollAdjustment', entityId: adj.id, after: { employee: e.code, ...input } });
      return adj.id;
    });
    return this.adjustmentView(await this.prisma.payrollAdjustment.findUniqueOrThrow({ where: { id }, include: { employee: { select: { code: true, name: true } } } }));
  }

  /**
   * Removing an adjustment that no approved payroll has taken. An advance is reversed: the employee hands the
   * money back to the same cash box (Dr cash / Cr 1320).
   */
  async deleteAdjustment(user: AuthUser, ctx: AuditContext, id: string) {
    await this.prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM payroll_adjustments WHERE id = ${id}::uuid FOR UPDATE`;
      if (!locked) throw notFound('التعديل');
      const a = await tx.payrollAdjustment.findUniqueOrThrow({ where: { id }, include: { employee: true } });
      assertBranchAccess(user, a.employee.branchId);
      await this.assertMonthOpen(tx, a.employee.branchId, a.effectiveMonth);
      if (a.payrollLineId) {
        const line = await tx.payrollLine.findUnique({ where: { id: a.payrollLineId }, include: { run: true } });
        if (line && line.run.status !== 'DRAFT') throw conflict('PAYROLL_CLOSED', 'التعديل داخل مرتبات معتمدة');
      }
      if (a.type === 'ADVANCE' && a.accountId) {
        const memo = `استرداد سلفة ${a.employee.name} (${a.employee.code})`;
        const journalEntryId = await postJournal(tx, {
          branchId: a.employee.branchId,
          refType: 'PAYROLL_ADVANCE_REVERSAL',
          refId: a.id,
          memo,
          createdById: user.id,
          lines: [
            { account: await ledgerCodeOf(tx, a.accountId), debit: a.amount },
            { account: ACCOUNTS.EMPLOYEE_ADVANCES, credit: a.amount, employeeId: a.employeeId },
          ],
        });
        await moveMoney(tx, { accountId: a.accountId, amount: a.amount, type: 'PAYROLL', refType: 'PAYROLL_ADVANCE_REVERSAL', refId: a.id, journalEntryId, description: memo, userId: user.id });
      }
      await tx.payrollAdjustment.delete({ where: { id } });
      await this.audit.record(tx, { ...ctx, branchId: a.employee.branchId }, { action: 'payroll_adjustment.delete', entityType: 'PayrollAdjustment', entityId: id, before: { ...a, amount: a.amount.toFixed(2) } });
    });
  }

  private adjustmentView(a: Prisma.PayrollAdjustmentGetPayload<{ include: { employee: { select: { code: true; name: true } } } }>) {
    return { ...a, amount: a.amount.toFixed(2) };
  }

  async adjustments(user: AuthUser, f: z.infer<typeof listAdjustmentsSchema>) {
    const rows = await this.prisma.payrollAdjustment.findMany({
      where: {
        ...(f.employeeId ? { employeeId: f.employeeId } : {}),
        ...(f.month ? { effectiveMonth: f.month } : {}),
        employee: { ...(f.branchId ? { branchId: f.branchId } : {}), ...(user.isSuperAdmin ? {} : { branchId: { in: user.branches.map((b) => b.id) } }) },
      },
      orderBy: [{ effectiveMonth: 'desc' }, { createdAt: 'desc' }],
      take: 500,
      include: { employee: { select: { code: true, name: true } } },
    });
    const lineIds = rows.map((r) => r.payrollLineId).filter((x): x is string => !!x);
    const lines = new Map((await this.prisma.payrollLine.findMany({ where: { id: { in: lineIds } }, include: { run: { select: { id: true, number: true, status: true } } } })).map((l) => [l.id, l.run]));
    return rows.map((r) => ({ ...this.adjustmentView(r), run: r.payrollLineId ? lines.get(r.payrollLineId) ?? null : null }));
  }

  // ── payroll runs ──

  /** Works out every line of a run from attendance, sales and adjustments (nothing written). */
  private async calculate(tx: Tx, runId: string | null, m: string, branchId: string, rules: PayrollRules) {
    const { start, end } = monthRange(m);
    const employees = await tx.employee.findMany({ where: { branchId, status: { in: ['ACTIVE', 'ON_LEAVE'] }, hireDate: { lte: end } }, orderBy: { code: 'asc' } });
    const ids = employees.map((e) => e.id);
    const [attendance, adjustments, sales] = await Promise.all([
      tx.attendance.findMany({ where: { employeeId: { in: ids }, workDate: { gte: start, lte: end } } }),
      tx.payrollAdjustment.findMany({
        where: { employeeId: { in: ids }, effectiveMonth: m, OR: [{ payrollLineId: null }, ...(runId ? [{ payrollLineId: { in: (await tx.payrollLine.findMany({ where: { runId }, select: { id: true } })).map((l) => l.id) } }] : [])] },
        orderBy: { createdAt: 'asc' },
      }),
      tx.salesInvoice.groupBy({
        by: ['salespersonId'],
        where: { salespersonId: { in: ids }, status: 'POSTED', postedAt: { gte: cairoInstant(`${m}-01`, '00:00'), lt: cairoInstant(`${nextMonth(m)}-01`, '00:00') } },
        _sum: { grandTotal: true, shippingFee: true, returnedTotal: true },
      }),
    ]);
    return employees.map((e) => {
      const days = attendance.filter((a) => a.employeeId === e.id);
      const s = sales.find((x) => x.salespersonId === e.id)?._sum;
      const salesNet = s ? sum([s.grandTotal ?? 0]).minus(s.shippingFee ?? 0).minus(s.returnedTotal ?? 0) : 0;
      const mine = adjustments.filter((a) => a.employeeId === e.id);
      const result = computePay(rules, {
        baseSalary: e.baseSalary.toString(),
        employedDays: employedDays(e.hireDate, m, rules.daysPerMonth),
        dailyHours: e.dailyHours?.toString() ?? null,
        monthlyLeaveDays: e.monthlyLeaveDays,
        commissionPercent: e.commissionPercent?.toString() ?? null,
        attendance: {
          absentDays: days.filter((d) => d.status === 'ABSENT').length,
          leaveDays: days.filter((d) => d.status === 'LEAVE').length,
          lateMinutes: days.filter((d) => d.status === 'PRESENT').map((d) => d.lateMinutes),
          overtimeMinutes: days.filter((d) => d.status === 'PRESENT').reduce((t, d) => t + d.overtimeMinutes, 0),
        },
        salesNet: salesNet.toString(),
        adjustments: mine.map((a) => ({ id: a.id, type: a.type, amount: a.amount.toString(), reason: a.reason })),
      });
      return { employee: e, result, adjustmentIds: mine.map((a) => a.id), attendanceDays: { present: days.filter((d) => d.status === 'PRESENT').length, absent: days.filter((d) => d.status === 'ABSENT').length, leave: days.filter((d) => d.status === 'LEAVE').length, holiday: days.filter((d) => d.status === 'HOLIDAY').length, annualLeave: days.filter((d) => d.status === 'ANNUAL_LEAVE').length } };
    });
  }

  private async writeLines(tx: Tx, runId: string, m: string, branchId: string, rules: PayrollRules) {
    const old = await tx.payrollLine.findMany({ where: { runId }, select: { id: true } });
    await tx.payrollAdjustment.updateMany({ where: { payrollLineId: { in: old.map((l) => l.id) } }, data: { payrollLineId: null } });
    await tx.payrollLine.deleteMany({ where: { runId } });
    for (const c of await this.calculate(tx, runId, m, branchId, rules)) {
      const line = await tx.payrollLine.create({
        data: {
          runId,
          employeeId: c.employee.id,
          baseSalary: new Prisma.Decimal(c.result.baseSalary),
          additions: new Prisma.Decimal(c.result.additions),
          deductions: new Prisma.Decimal(c.result.deductions),
          netPay: new Prisma.Decimal(c.result.netPay),
          breakdown: { ...c.result, attendance: c.attendanceDays, salary: c.employee.baseSalary.toFixed(2) } as unknown as Prisma.InputJsonValue,
        },
      });
      if (c.adjustmentIds.length) await tx.payrollAdjustment.updateMany({ where: { id: { in: c.adjustmentIds } }, data: { payrollLineId: line.id } });
    }
  }

  async createRun(user: AuthUser, ctx: AuditContext, input: z.infer<typeof runSchema>) {
    assertBranchAccess(user, input.branchId);
    const rules = await this.settings.get('payroll.rules');
    const id = await this.prisma.$transaction(
      async (tx) => {
        const branch = await tx.branch.findUnique({ where: { id: input.branchId } });
        if (!branch) throw notFound('الفرع');
        if (await tx.payrollRun.findUnique({ where: { month_branchId: input } })) throw conflict('RUN_EXISTS', `مرتبات شهر ${input.month} لهذا الفرع موجودة بالفعل`);
        const number = (await branchDocument(tx, 'PAY', branch.code)).formatted;
        const run = await tx.payrollRun.create({ data: { number, month: input.month, branchId: branch.id, rulesSnapshot: rules as Prisma.InputJsonValue, createdById: user.id } });
        await this.writeLines(tx, run.id, input.month, branch.id, rules);
        await this.audit.record(tx, { ...ctx, branchId: branch.id }, { action: 'payroll_run.create', entityType: 'PayrollRun', entityId: run.id, after: { number, ...input } });
        return run.id;
      },
      { timeout: 60_000 },
    );
    return this.getRun(user, id);
  }

  private async lockRun(tx: Tx, user: AuthUser, id: string) {
    const [locked] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM payroll_runs WHERE id = ${id}::uuid FOR UPDATE`;
    if (!locked) throw notFound('المرتبات');
    const run = await tx.payrollRun.findUniqueOrThrow({ where: { id }, include: { branch: true } });
    assertBranchAccess(user, run.branchId);
    return run;
  }

  /** Draft runs are recalculated with today's attendance, adjustments and settings. */
  async recompute(user: AuthUser, ctx: AuditContext, id: string) {
    const rules = await this.settings.get('payroll.rules');
    await this.prisma.$transaction(
      async (tx) => {
        const run = await this.lockRun(tx, user, id);
        if (run.status !== 'DRAFT') throw conflict('RUN_STATE', 'المرتبات معتمدة بالفعل');
        await this.writeLines(tx, id, run.month, run.branchId, rules);
        await tx.payrollRun.update({ where: { id }, data: { rulesSnapshot: rules as Prisma.InputJsonValue } });
        await this.audit.record(tx, { ...ctx, branchId: run.branchId }, { action: 'payroll_run.recompute', entityType: 'PayrollRun', entityId: id });
      },
      { timeout: 60_000 },
    );
    return this.getRun(user, id);
  }

  async deleteRun(user: AuthUser, ctx: AuditContext, id: string) {
    await this.prisma.$transaction(async (tx) => {
      const run = await this.lockRun(tx, user, id);
      if (run.status !== 'DRAFT') throw conflict('RUN_STATE', 'لا يمكن حذف مرتبات معتمدة');
      const lines = await tx.payrollLine.findMany({ where: { runId: id }, select: { id: true } });
      await tx.payrollAdjustment.updateMany({ where: { payrollLineId: { in: lines.map((l) => l.id) } }, data: { payrollLineId: null } });
      await tx.payrollLine.deleteMany({ where: { runId: id } });
      await tx.payrollRun.delete({ where: { id } });
      await this.audit.record(tx, { ...ctx, branchId: run.branchId }, { action: 'payroll_run.delete', entityType: 'PayrollRun', entityId: id, before: { number: run.number, month: run.month } });
    });
  }

  /**
   * Approval freezes the run and accrues it: Dr 5400 salaries (net + advances recovered) / Cr 1320 advances,
   * Cr 2200 salaries payable. Refused when anything changed since the last calculation or a net pay is negative.
   */
  async approve(user: AuthUser, ctx: AuditContext, id: string) {
    await this.prisma.$transaction(
      async (tx) => {
        const run = await this.lockRun(tx, user, id);
        if (run.status !== 'DRAFT') throw conflict('RUN_STATE', 'المرتبات معتمدة بالفعل');
        const rules = await this.settings.get('payroll.rules', tx);
        const lines = await tx.payrollLine.findMany({ where: { runId: id }, include: { employee: true } });
        const fresh = await this.calculate(tx, id, run.month, run.branchId, rules);
        const same =
          fresh.length === lines.length &&
          fresh.every((c) => {
            const l = lines.find((x) => x.employeeId === c.employee.id);
            const b = l?.breakdown as unknown as PayrollResult | undefined;
            return !!l && l.netPay.toFixed(2) === c.result.netPay && sameItems(b, c.result);
          });
        if (!same) throw conflict('RUN_STALE', 'حصلت تغييرات في الحضور أو التعديلات أو الإعدادات بعد الحساب؛ أعد الحساب ثم اعتمد');
        const negative = lines.filter((l) => l.netPay.lt(0));
        if (negative.length) throw conflict('NEGATIVE_NET', `صافي مرتب سالب: ${negative.map((l) => l.employee.name).join('، ')}. انقل جزءًا من السلفة/الخصم للشهر التالي`, { employees: negative.map((l) => l.employeeId) });

        const journal = lines.flatMap((l) => {
          const advances = money((l.breakdown as unknown as PayrollResult).advances);
          return [
            { account: ACCOUNTS.SALARIES, debit: l.netPay.plus(advances.toFixed(2)), employeeId: l.employeeId },
            { account: ACCOUNTS.EMPLOYEE_ADVANCES, credit: advances.toFixed(2), employeeId: l.employeeId },
            { account: ACCOUNTS.SALARIES_PAYABLE, credit: l.netPay, employeeId: l.employeeId },
          ];
        });
        const journalEntryId = await postJournal(tx, { branchId: run.branchId, refType: 'PAYROLL', refId: id, memo: `مرتبات ${run.month} — ${run.number}`, createdById: user.id, lines: journal, date: monthRange(run.month).end });
        await tx.payrollRun.update({ where: { id }, data: { status: 'APPROVED', approvedById: user.id, approvedAt: new Date(), journalEntryId } });
        // Nothing to pay: the line is settled at once.
        const zero = lines.filter((l) => l.netPay.isZero()).map((l) => l.id);
        if (zero.length) await tx.payrollLine.updateMany({ where: { id: { in: zero } }, data: { paidAt: new Date(), paidById: user.id } });
        if (zero.length === lines.length) await tx.payrollRun.update({ where: { id }, data: { status: 'PAID', paidAt: new Date() } });
        const total = sum(lines.map((l) => l.netPay.toString()));
        await this.audit.record(tx, { ...ctx, branchId: run.branchId }, { action: 'payroll_run.approve', entityType: 'PayrollRun', entityId: id, after: { number: run.number, employees: lines.length, net: total.toFixed(2) } });
      },
      { timeout: 60_000 },
    );
    return this.getRun(user, id);
  }

  /** Pays approved lines from one cash box: Dr 2200 / Cr cash. Several payments (e.g. two boxes) are allowed. */
  async pay(user: AuthUser, ctx: AuditContext, id: string, input: z.infer<typeof paySchema>) {
    await this.prisma.$transaction(async (tx) => {
      const run = await this.lockRun(tx, user, id);
      if (run.status === 'DRAFT') throw conflict('RUN_STATE', 'اعتمد المرتبات قبل الصرف');
      const unpaid = await tx.payrollLine.findMany({ where: { runId: id, paidAt: null, ...(input.lineIds ? { id: { in: input.lineIds } } : {}) }, include: { employee: true } });
      if (input.lineIds && unpaid.length !== input.lineIds.length) throw conflict('LINE_PAID', 'بعض المرتبات المختارة اتصرفت بالفعل');
      if (!unpaid.length) throw conflict('NOTHING_TO_PAY', 'كل المرتبات اتصرفت');
      const account = await tx.financialAccount.findUnique({ where: { id: input.accountId } });
      if (!account || account.status !== 'ACTIVE') throw notFound('الخزنة');
      if (account.branchId) assertBranchAccess(user, account.branchId);
      const total = new Prisma.Decimal(sum(unpaid.map((l) => l.netPay.toString())).toFixed(2));
      const memo = `صرف مرتبات ${run.month} — ${run.number} (${unpaid.length} موظف)`;
      const journalEntryId = await postJournal(tx, {
        branchId: run.branchId,
        refType: 'PAYROLL_PAYMENT',
        refId: id,
        memo,
        createdById: user.id,
        lines: [...unpaid.map((l) => ({ account: ACCOUNTS.SALARIES_PAYABLE, debit: l.netPay, employeeId: l.employeeId, memo: l.employee.name })), { account: await ledgerCodeOf(tx, account.id), credit: total }],
      });
      await moveMoney(tx, { accountId: account.id, amount: total.negated(), type: 'PAYROLL', refType: 'PAYROLL_RUN', refId: id, journalEntryId, description: memo, userId: user.id });
      const now = new Date();
      for (const l of unpaid) await tx.payrollLine.update({ where: { id: l.id }, data: { paidAt: now, paidById: user.id, paidFromAccountId: account.id, paymentJournalId: journalEntryId } });
      const left = await tx.payrollLine.count({ where: { runId: id, paidAt: null } });
      if (!left) await tx.payrollRun.update({ where: { id }, data: { status: 'PAID', paidAt: now } });
      await this.audit.record(tx, { ...ctx, branchId: run.branchId }, { action: 'payroll_run.pay', entityType: 'PayrollRun', entityId: id, after: { account: account.name, total: total.toFixed(2), employees: unpaid.map((l) => l.employee.code) } });
    });
    return this.getRun(user, id);
  }

  async runs(user: AuthUser, f: { branchId?: string; year?: string }) {
    const rows = await this.prisma.payrollRun.findMany({
      where: { ...(f.branchId ? { branchId: f.branchId } : {}), ...(f.year ? { month: { startsWith: f.year } } : {}), ...(user.isSuperAdmin ? {} : { branchId: { in: user.branches.map((b) => b.id) } }) },
      orderBy: [{ month: 'desc' }, { createdAt: 'desc' }],
      include: { branch: { select: { code: true, nameAr: true } }, lines: { select: { netPay: true, paidAt: true } } },
    });
    return rows.map(({ lines, ...r }) => ({
      ...r,
      employees: lines.length,
      netTotal: sum(lines.map((l) => l.netPay.toString())).toFixed(2),
      paidTotal: sum(lines.filter((l) => l.paidAt).map((l) => l.netPay.toString())).toFixed(2),
    }));
  }

  async getRun(user: AuthUser, id: string) {
    const run = await this.prisma.payrollRun.findUnique({
      where: { id },
      include: { branch: { select: { code: true, nameAr: true } }, lines: { include: { employee: { select: { id: true, code: true, name: true, jobTitle: true } }, }, orderBy: { employee: { code: 'asc' } } } },
    });
    if (!run) throw notFound('المرتبات');
    assertBranchAccess(user, run.branchId);
    const people = new Map((await this.prisma.user.findMany({ where: { id: { in: [run.createdById, run.approvedById].filter((x): x is string => !!x) } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
    const accounts = new Map((await this.prisma.financialAccount.findMany({ where: { id: { in: run.lines.map((l) => l.paidFromAccountId).filter((x): x is string => !!x) } }, select: { id: true, name: true } })).map((a) => [a.id, a.name]));
    // Draft runs: flag when attendance / adjustments / settings changed after the calculation.
    let stale = false;
    if (run.status === 'DRAFT') {
      const rules = await this.settings.get('payroll.rules');
      const fresh = await this.prisma.$transaction((tx) => this.calculate(tx, run.id, run.month, run.branchId, rules));
      stale = fresh.length !== run.lines.length || fresh.some((c) => {
        const l = run.lines.find((x) => x.employeeId === c.employee.id);
        return !l || !sameItems(l.breakdown, c.result);
      });
    }
    const lines = run.lines;
    const total = (pick: (l: (typeof lines)[number]) => Prisma.Decimal) => sum(lines.map((l) => pick(l).toString())).toFixed(2);
    return {
      ...run,
      stale,
      createdByName: people.get(run.createdById) ?? null,
      approvedByName: run.approvedById ? people.get(run.approvedById) ?? null : null,
      totals: {
        base: total((l) => l.baseSalary),
        additions: total((l) => l.additions),
        deductions: total((l) => l.deductions),
        net: total((l) => l.netPay),
        paid: sum(run.lines.filter((l) => l.paidAt).map((l) => l.netPay.toString())).toFixed(2),
      },
      lines: run.lines.map((l) => ({
        ...l,
        baseSalary: l.baseSalary.toFixed(2),
        additions: l.additions.toFixed(2),
        deductions: l.deductions.toFixed(2),
        netPay: l.netPay.toFixed(2),
        paidFromAccountName: l.paidFromAccountId ? accounts.get(l.paidFromAccountId) ?? null : null,
      })),
    };
  }

  /** Everything a printed payslip shows. */
  async payslip(user: AuthUser, lineId: string) {
    const l = await this.prisma.payrollLine.findUnique({
      where: { id: lineId },
      include: { run: { include: { branch: { select: { code: true, nameAr: true } } } }, employee: { select: { id: true, code: true, name: true, jobTitle: true, hireDate: true } } },
    });
    if (!l) throw notFound('قسيمة المرتب');
    assertBranchAccess(user, l.run.branchId);
    const company = await this.settings.get('general.company');
    const account = l.paidFromAccountId ? await this.prisma.financialAccount.findUnique({ where: { id: l.paidFromAccountId }, select: { name: true } }) : null;
    return {
      company,
      run: { id: l.run.id, number: l.run.number, month: l.run.month, status: l.run.status, branch: l.run.branch },
      employee: l.employee,
      baseSalary: l.baseSalary.toFixed(2),
      additions: l.additions.toFixed(2),
      deductions: l.deductions.toFixed(2),
      netPay: l.netPay.toFixed(2),
      breakdown: l.breakdown,
      paidAt: l.paidAt,
      paidFrom: account?.name ?? null,
    };
  }
}

@Controller()
export class PayrollController {
  constructor(private readonly payroll: PayrollService) {}

  @Get('payroll/adjustments')
  @RequirePermission('hr.payroll.manage')
  adjustments(@CurrentUser() user: AuthUser, @Query() q: unknown) {
    return this.payroll.adjustments(user, parse(listAdjustmentsSchema, q));
  }

  /** Advances move money out of a cash box: they also need cash rights. */
  @Post('payroll/adjustments')
  @RequirePermission('hr.payroll.manage')
  createAdjustment(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    const input = parse(adjustmentSchema, body);
    if (input.type === 'ADVANCE' && !user.permissions.has('finance.accounts.manage')) throw new AppError('FORBIDDEN', 'صرف السلف من الخزنة يحتاج صلاحية إدارة الخزن', HttpStatus.FORBIDDEN);
    return this.payroll.createAdjustment(user, auditCtx(req), input);
  }

  @Delete('payroll/adjustments/:id')
  @RequirePermission('hr.payroll.manage')
  deleteAdjustment(@CurrentUser() user: AuthUser, @Param('id') id: string, @Req() req: AppRequest) {
    return this.payroll.deleteAdjustment(user, auditCtx(req), parse(uuid, id)).then(() => ({ ok: true }));
  }

  @Get('payroll/runs')
  @RequirePermission('hr.payroll.manage')
  runs(@CurrentUser() user: AuthUser, @Query() q: unknown) {
    return this.payroll.runs(user, parse(z.object({ branchId: z.string().uuid().optional(), year: z.string().regex(/^\d{4}$/).optional() }), q));
  }

  @Get('payroll/runs/:id')
  @RequirePermission('hr.payroll.manage')
  run(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.payroll.getRun(user, parse(uuid, id));
  }

  @Post('payroll/runs')
  @RequirePermission('hr.payroll.manage')
  create(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.payroll.createRun(user, auditCtx(req), parse(runSchema, body));
  }

  @Post('payroll/runs/:id/recompute')
  @HttpCode(200)
  @RequirePermission('hr.payroll.manage')
  recompute(@CurrentUser() user: AuthUser, @Param('id') id: string, @Req() req: AppRequest) {
    return this.payroll.recompute(user, auditCtx(req), parse(uuid, id));
  }

  @Delete('payroll/runs/:id')
  @RequirePermission('hr.payroll.manage')
  remove(@CurrentUser() user: AuthUser, @Param('id') id: string, @Req() req: AppRequest) {
    return this.payroll.deleteRun(user, auditCtx(req), parse(uuid, id)).then(() => ({ ok: true }));
  }

  /** Approval accrues the salary expense (no money moves until payment). */
  @Post('payroll/runs/:id/approve')
  @HttpCode(200)
  @RequirePermission('hr.payroll.manage')
  approve(@CurrentUser() user: AuthUser, @Param('id') id: string, @Req() req: AppRequest) {
    return this.payroll.approve(user, auditCtx(req), parse(uuid, id));
  }

  @Post('payroll/runs/:id/pay')
  @HttpCode(200)
  @RequirePermission('hr.payroll.manage')
  pay(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    if (!user.permissions.has('finance.accounts.manage')) throw new AppError('FORBIDDEN', 'صرف المرتبات من الخزنة يحتاج صلاحية إدارة الخزن', HttpStatus.FORBIDDEN);
    return this.payroll.pay(user, auditCtx(req), parse(uuid, id), parse(paySchema, body));
  }

  @Get('payroll/lines/:id/payslip')
  @RequirePermission('hr.payroll.manage')
  payslip(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.payroll.payslip(user, parse(uuid, id));
  }
}
