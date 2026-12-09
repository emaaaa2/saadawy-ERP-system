import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, accountBalance } from '../src/finance/ledger';
import { PrismaService } from '../src/prisma/prisma.service';
import { Client, createTestApp, resetDatabase, setupOwner } from './app';

/**
 * Phase 13 — employees, attendance (manual + import), adjustments, payroll runs (R21, D17).
 * The formulas follow the settings (each rule off by default); approval accrues, payment moves cash;
 * approved months are frozen; the books reconcile after every step.
 */
describe('employees & payroll', () => {
  let app: INestApplication;
  let owner: Client;
  let prisma: PrismaService;
  let branchId: string;
  let mainBox: string;
  const emp: Record<string, string> = {};
  let runId: string;
  const MONTH = '2026-11';

  const ledger = async (code: string) => Number(await accountBalance(prisma, code));
  const box = async () => Number((await prisma.financialAccount.findUniqueOrThrow({ where: { id: mainBox } })).balance);

  async function expectBooksReconcile() {
    for (const b of await prisma.financialAccount.findMany({ include: { ledgerAccount: true } })) {
      expect(await ledger(b.ledgerAccount.code), b.name).toBeCloseTo(Number(b.balance), 2);
    }
    // 1320 = advances paid out and not yet recovered by an approved payroll.
    const open = await prisma.payrollAdjustment.findMany({ where: { type: 'ADVANCE' }, include: {} });
    const lines = await prisma.payrollLine.findMany({ where: { id: { in: open.map((a) => a.payrollLineId).filter((x): x is string => !!x) } }, include: { run: true } });
    const recovered = new Set(lines.filter((l) => l.run.status !== 'DRAFT').map((l) => l.id));
    const outstanding = open.filter((a) => !a.payrollLineId || !recovered.has(a.payrollLineId)).reduce((s, a) => s + Number(a.amount), 0);
    expect(await ledger(ACCOUNTS.EMPLOYEE_ADVANCES), 'advances').toBeCloseTo(outstanding, 2);
    // 2200 = approved net pay not yet paid (liability: credit-positive).
    const unpaid = await prisma.payrollLine.aggregate({ where: { paidAt: null, run: { status: { not: 'DRAFT' } } }, _sum: { netPay: true } });
    expect(-(await ledger(ACCOUNTS.SALARIES_PAYABLE)), 'salaries payable').toBeCloseTo(Number(unpaid._sum.netPay ?? 0), 2);
    const [tb] = await prisma.$queryRaw<{ d: string; c: string }[]>`SELECT SUM(debit)::text d, SUM(credit)::text c FROM journal_lines`;
    expect(tb!.d).toBe(tb!.c);
  }

  const att = (employeeId: string, workDate: string, extra: object = {}) => owner.put('/attendance', { employeeId, workDate, ...extra });

  beforeAll(async () => {
    await resetDatabase();
    app = await createTestApp();
    prisma = app.get(PrismaService);
    const s = await setupOwner(app);
    owner = s.client;
    branchId = s.branchId;
    mainBox = (await prisma.financialAccount.findFirstOrThrow({ where: { type: 'CASH_BOX', isDefault: true } })).id;
    const cap = await owner.post('/treasury/vouchers', { type: 'DEPOSIT', purpose: 'CAPITAL', toAccountId: mainBox, amount: '50000', description: 'رأس مال' });
    expect(cap.status).toBe(201);
  });
  afterAll(async () => {
    await app?.close();
  });

  it('creates employees with gapless codes and validates input', async () => {
    const a = await owner.post('/employees', { name: 'أحمد علي', phone: '01001234567', jobTitle: 'كاشير', branchId, hireDate: '2026-01-10', baseSalary: '6000', commissionPercent: '1' });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body).toMatchObject({ code: 1, baseSalary: '6000.00', phone: '201001234567' });
    emp.ahmed = a.body.id;
    const b = await owner.post('/employees', { name: 'منى سمير', branchId, hireDate: '2026-11-16', baseSalary: '4500', dailyHours: '8' });
    expect(b.body.code).toBe(2);
    emp.mona = b.body.id;
    const c = await owner.post('/employees', { name: 'خالد', branchId, hireDate: '2026-01-01', baseSalary: '3000' });
    emp.khaled = c.body.id;

    const bad = await owner.post('/employees', { name: 'س', branchId, hireDate: '2026-01-01', baseSalary: '-5', phone: '123' });
    expect(bad.status).toBe(422);
    const list = await owner.get('/employees?status=CURRENT&q=منى');
    expect(list.body.map((e: { code: number }) => e.code)).toEqual([2]);
  });

  it('records attendance and works out late / overtime minutes from the times', async () => {
    const late = await att(emp.ahmed!, `${MONTH}-02`, { checkIn: '10:40', checkOut: '22:40' });
    expect(late.status, JSON.stringify(late.body)).toBe(200);
    expect(late.body).toMatchObject({ checkIn: '10:40', checkOut: '22:40', lateMinutes: 40, overtimeMinutes: 0 });
    const ot = await att(emp.ahmed!, `${MONTH}-03`, { checkIn: '10:00', checkOut: '23:30' });
    expect(ot.body).toMatchObject({ lateMinutes: 0, overtimeMinutes: 90 });
    // Mona works 8 hours a day: 9 h = 60 min overtime; and she starts late at 10:05 (5 min).
    const m = await att(emp.mona!, `${MONTH}-17`, { checkIn: '10:05', checkOut: '19:05' });
    expect(m.body).toMatchObject({ lateMinutes: 5, overtimeMinutes: 60 });
    // Manual minutes win; absent days carry no minutes.
    expect((await att(emp.ahmed!, `${MONTH}-04`, { checkIn: '10:20', lateMinutes: 5 })).body.lateMinutes).toBe(5);
    expect((await att(emp.ahmed!, `${MONTH}-05`, { status: 'ABSENT', checkIn: '10:20' })).body).toMatchObject({ status: 'ABSENT', lateMinutes: 0, checkIn: null });
    // Same day again = edit, never a second row.
    await att(emp.ahmed!, `${MONTH}-04`, { checkIn: '10:20' });
    expect(await prisma.attendance.count({ where: { employeeId: emp.ahmed } })).toBe(4);

    const month = await owner.get(`/attendance?employeeId=${emp.ahmed}&month=${MONTH}`);
    expect(month.body.summary).toMatchObject({ present: 3, absent: 1, lateMinutes: 60, overtimeMinutes: 90 });
    const day = await owner.get(`/attendance?date=${MONTH}-17&branchId=${branchId}`);
    expect(day.body.rows).toHaveLength(3);
    expect(day.body.rows.find((r: { employee: { id: string } }) => r.employee.id === emp.mona).record.checkIn).toBe('10:05');
  });

  it('imports attendance: checks the whole file first, saves nothing on errors', async () => {
    const bad = ['كود الموظف,التاريخ,الحالة,الحضور,الانصراف', `1,06/11/2026,حاضر,10:00,22:00`, `99,2026-11-07,حاضر,10:00,22:00`, `1,2026-11-08,طاير,,`].join('\n');
    const dry = await owner.agent.post('/api/v1/attendance/import?commit=1').set('X-CSRF-Token', owner.csrf).attach('file', Buffer.from(bad), 'att.csv');
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    expect(dry.body.saved).toBe(0);
    expect(dry.body.issues.map((i: { row: number }) => i.row)).toEqual([3, 4]);
    expect(await prisma.attendance.count({ where: { source: 'IMPORT' } })).toBe(0);

    const good = ['كود الموظف,التاريخ,الحالة,الحضور,الانصراف', `1,06/11/2026,حاضر,10:00,22:00`, `1,2026-11-07,غائب,,`, `3,2026-11-07,إجازة,,`, `3,2026-11-08,إجازة,,`].join('\n');
    const check = await owner.agent.post('/api/v1/attendance/import').set('X-CSRF-Token', owner.csrf).attach('file', Buffer.from(good), 'att.csv');
    expect(check.body).toMatchObject({ valid: 4, saved: 0, issues: [] });
    const ok = await owner.agent.post('/api/v1/attendance/import?commit=1').set('X-CSRF-Token', owner.csrf).attach('file', Buffer.from(good), 'att.csv');
    expect(ok.body.saved).toBe(4);
    // Importing the same sheet again overwrites, never duplicates.
    await owner.agent.post('/api/v1/attendance/import?commit=1').set('X-CSRF-Token', owner.csrf).attach('file', Buffer.from(good), 'att.csv');
    expect(await prisma.attendance.count({ where: { source: 'IMPORT' } })).toBe(4);
  });

  it('records adjustments; an advance leaves the cash box at once', async () => {
    const before = await box();
    const bonus = await owner.post('/payroll/adjustments', { employeeId: emp.ahmed, type: 'BONUS', amount: '300', effectiveMonth: MONTH, reason: 'تارجت المبيعات' });
    expect(bonus.status, JSON.stringify(bonus.body)).toBe(201);
    await owner.post('/payroll/adjustments', { employeeId: emp.ahmed, type: 'PENALTY', amount: '100', effectiveMonth: MONTH, reason: 'تأخير متكرر' });
    const noBox = await owner.post('/payroll/adjustments', { employeeId: emp.ahmed, type: 'ADVANCE', amount: '500', effectiveMonth: MONTH, reason: 'سلفة' });
    expect(noBox.status).toBe(422);
    const adv = await owner.post('/payroll/adjustments', { employeeId: emp.ahmed, type: 'ADVANCE', amount: '500', effectiveMonth: MONTH, reason: 'سلفة شخصية', accountId: mainBox });
    expect(adv.status).toBe(201);
    expect(await box()).toBeCloseTo(before - 500, 2);
    // A cancelled advance comes back to the box.
    const extra = await owner.post('/payroll/adjustments', { employeeId: emp.khaled, type: 'ADVANCE', amount: '200', effectiveMonth: MONTH, reason: 'سلفة خطأ', accountId: mainBox });
    expect((await owner.delete(`/payroll/adjustments/${extra.body.id}`)).status).toBe(200);
    expect(await box()).toBeCloseTo(before - 500, 2);
    await expectBooksReconcile();
  });

  it('with the default settings pays salary ± manual adjustments only (D17: no assumed policy)', async () => {
    // Commission sales: 10,000 posted for Ahmed in November (+ one in December that must not count).
    const ownerUser = await prisma.user.findFirstOrThrow({ where: { username: 'owner' } });
    for (const [n, [total, postedAt]] of ([['10000', '2026-11-20T12:00:00Z'], ['999', '2026-12-01T12:00:00Z']] as const).entries()) {
      await prisma.salesInvoice.create({ data: { number: `INV-T-${n}`, idempotencyKey: randomUUID(), branchId, createdById: ownerUser.id, salespersonId: emp.ahmed, status: 'POSTED', subtotal: total, grandTotal: total, postedAt: new Date(postedAt) } });
    }
    const run = await owner.post('/payroll/runs', { month: MONTH, branchId });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    runId = run.body.id;
    expect(run.body.number).toBe('PAY-01-000001');
    const line = (id: string) => run.body.lines.find((l: { employeeId: string }) => l.employeeId === id);
    expect(line(emp.ahmed!)).toMatchObject({ baseSalary: '6000.00', additions: '300.00', deductions: '600.00', netPay: '5700.00' });
    // Mona joined on the 16th: 15 of 30 days.
    expect(line(emp.mona!)).toMatchObject({ baseSalary: '2250.00', netPay: '2250.00' });
    expect(line(emp.khaled!).netPay).toBe('3000.00');
    expect((await owner.post('/payroll/runs', { month: MONTH, branchId })).body.error.code).toBe('RUN_EXISTS');
  });

  it('enabled rules change the result; approval refuses a stale calculation', async () => {
    const rules = (await owner.get('/settings/payroll.rules')).body.value;
    const put = await owner.put('/settings/payroll.rules', {
      value: { ...rules, absence: { enabled: true, days: 1 }, late: { enabled: true, graceMinutes: 10, multiplier: 1 }, overtime: { enabled: true, multiplier: 1.5 }, excessLeave: { enabled: true }, commission: { enabled: true } },
    });
    expect(put.status).toBe(200);
    expect((await owner.get(`/payroll/runs/${runId}`)).body.stale).toBe(true);
    const stale = await owner.post(`/payroll/runs/${runId}/approve`);
    expect(stale.body.error.code).toBe('RUN_STALE');

    const r = await owner.post(`/payroll/runs/${runId}/recompute`);
    expect(r.body.stale).toBe(false);
    const ahmed = r.body.lines.find((l: { employeeId: string }) => l.employeeId === emp.ahmed);
    const items = Object.fromEntries(ahmed.breakdown.items.filter((i: { key: string }) => i.key !== 'adjustment').map((i: { key: string; amount: string }) => [i.key, i.amount]));
    // daily 200, minute 0.27778: absent 2 days (5th, 7th) = 400; late (40−10)+(20−10) = 40 min = 11.11;
    // overtime 90 min × 1.5 = 37.50; commission 1% of 10,000 = 100.
    expect(items).toEqual({ base: '6000.00', absence: '400.00', late: '11.11', overtime: '37.50', commission: '100.00' });
    expect(ahmed).toMatchObject({ additions: '437.50', deductions: '1011.11', netPay: '5426.39' });
    // Khaled: 2 leave days, within the 4-day allowance → nothing taken.
    expect(r.body.lines.find((l: { employeeId: string }) => l.employeeId === emp.khaled).netPay).toBe('3000.00');
    // Mona: 8-hour day → minute = 150/8/60; overtime 60 × 0.3125 × 1.5 = 28.13; late 5 min is inside the grace.
    expect(r.body.lines.find((l: { employeeId: string }) => l.employeeId === emp.mona).netPay).toBe('2278.13');
  });

  it('approval accrues the run and freezes the month', async () => {
    const ok = await owner.post(`/payroll/runs/${runId}/approve`);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.status).toBe('APPROVED');
    const net = 5426.39 + 2278.13 + 3000;
    expect(Number(ok.body.totals.net)).toBeCloseTo(net, 2);
    expect(await ledger(ACCOUNTS.SALARIES)).toBeCloseTo(net + 500, 2); // advance recovered = part of the salary cost
    expect(-(await ledger(ACCOUNTS.SALARIES_PAYABLE))).toBeCloseTo(net, 2);
    expect(await ledger(ACCOUNTS.EMPLOYEE_ADVANCES)).toBeCloseTo(0, 2);
    await expectBooksReconcile();

    expect((await att(emp.ahmed!, `${MONTH}-10`, { checkIn: '10:00' })).body.error.code).toBe('PAYROLL_CLOSED');
    expect((await owner.post('/payroll/adjustments', { employeeId: emp.ahmed, type: 'BONUS', amount: '50', effectiveMonth: MONTH, reason: 'متأخر' })).body.error.code).toBe('PAYROLL_CLOSED');
    expect((await owner.post(`/payroll/runs/${runId}/recompute`)).body.error.code).toBe('RUN_STATE');
    expect((await owner.delete(`/payroll/runs/${runId}`)).status).toBe(409);
    // The database refuses too.
    await expect(prisma.payrollLine.updateMany({ where: { runId }, data: { netPay: 1 } })).rejects.toThrow();
    await expect(prisma.payrollAdjustment.deleteMany({ where: { employeeId: emp.ahmed, effectiveMonth: MONTH } })).rejects.toThrow();
  });

  it('pays from a cash box, partly then the rest; never twice', async () => {
    const run = (await owner.get(`/payroll/runs/${runId}`)).body;
    const ahmed = run.lines.find((l: { employeeId: string }) => l.employeeId === emp.ahmed);
    const before = await box();
    const one = await owner.post(`/payroll/runs/${runId}/pay`, { accountId: mainBox, lineIds: [ahmed.id] });
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body.status).toBe('APPROVED');
    expect(await box()).toBeCloseTo(before - 5426.39, 2);
    expect((await owner.post(`/payroll/runs/${runId}/pay`, { accountId: mainBox, lineIds: [ahmed.id] })).body.error.code).toBe('LINE_PAID');
    await expectBooksReconcile();

    const rest = await owner.post(`/payroll/runs/${runId}/pay`, { accountId: mainBox });
    expect(rest.body.status).toBe('PAID');
    expect(await box()).toBeCloseTo(before - 5426.39 - 2278.13 - 3000, 2);
    expect(await ledger(ACCOUNTS.SALARIES_PAYABLE)).toBeCloseTo(0, 2);
    expect((await owner.post(`/payroll/runs/${runId}/pay`, { accountId: mainBox })).body.error.code).toBe('NOTHING_TO_PAY');
    await expectBooksReconcile();

    const slip = await owner.get(`/payroll/lines/${ahmed.id}/payslip`);
    expect(slip.status).toBe(200);
    expect(slip.body).toMatchObject({ netPay: '5426.39', employee: { code: 1 }, run: { month: MONTH }, paidFrom: expect.any(String), company: { nameAr: 'سعداوي' } });
    expect(slip.body.breakdown.items.length).toBeGreaterThan(4);
  });

  it('refuses to approve a negative net pay', async () => {
    await owner.post('/payroll/adjustments', { employeeId: emp.khaled, type: 'ADVANCE', amount: '4000', effectiveMonth: '2026-12', reason: 'سلفة كبيرة', accountId: mainBox });
    const run = await owner.post('/payroll/runs', { month: '2026-12', branchId });
    expect(run.body.lines.find((l: { employeeId: string }) => l.employeeId === emp.khaled).netPay).toBe('-1000.00');
    const res = await owner.post(`/payroll/runs/${run.body.id}/approve`);
    expect(res.body.error.code).toBe('NEGATIVE_NET');
    // Deleting the draft releases its adjustments for a new run.
    expect((await owner.delete(`/payroll/runs/${run.body.id}`)).status).toBe(200);
    expect(await prisma.payrollAdjustment.count({ where: { effectiveMonth: '2026-12', payrollLineId: { not: null } } })).toBe(0);
    await expectBooksReconcile();
  });

  it('keeps salaries away from users without payroll rights', async () => {
    const role = await prisma.role.findFirstOrThrow({ where: { key: 'CASHIER' } });
    const u = await owner.post('/users', { username: 'hrclerk', displayName: 'موظف شؤون', password: 'Clerk2026pass', roleIds: [role.id], branchIds: [branchId] });
    expect(u.status, JSON.stringify(u.body)).toBe(201);
    await prisma.user.update({ where: { id: u.body.id }, data: { mustChangePassword: false } });
    await prisma.userPermission.create({ data: { userId: u.body.id, permissionKey: 'hr.employees.manage', granted: true } });
    const clerk = new Client(app);
    expect((await clerk.login('hrclerk', 'Clerk2026pass')).status).toBe(200);
    const list = await clerk.get('/employees');
    expect(list.status).toBe(200);
    expect(list.body.every((e: { baseSalary: string | null }) => e.baseSalary === null)).toBe(true);
    // Without payroll rights an edit keeps the pay terms.
    const edit = await clerk.patch(`/employees/${emp.khaled}`, { name: 'خالد محمود', branchId, hireDate: '2026-01-01', baseSalary: '99999' });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    expect(Number((await prisma.employee.findUniqueOrThrow({ where: { id: emp.khaled } })).baseSalary)).toBe(3000);
    expect((await clerk.get('/payroll/runs')).status).toBe(403);
    expect((await clerk.post('/payroll/adjustments', { employeeId: emp.khaled, type: 'BONUS', amount: '10', effectiveMonth: '2027-01', reason: 'محاولة' })).status).toBe(403);
  });
});
