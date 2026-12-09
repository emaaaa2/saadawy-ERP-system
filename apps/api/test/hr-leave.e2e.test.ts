import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, createTestApp, resetDatabase, setupOwner } from './app';

/**
 * HR gaps (after stage 20): yearly paid leave with its own balance (not counted against monthly days off, never
 * deducted from pay), and employee reports — leave balances, advances outstanding, expenses charged to employees.
 */
describe('HR: annual leave and employee reports', () => {
  let app: INestApplication;
  let owner: Client;
  let branchId: string;
  const emp: Record<string, string> = {};
  const att = (employeeId: string, workDate: string, status: string) => owner.put('/attendance', { employeeId, workDate, status });
  const balance = async (id: string, year = 2026) => (await owner.get(`/employees/${id}/leave?year=${year}`)).body as { entitlement: number; taken: number; remaining: number };
  const report = async (key: string, q: string) => {
    const r = await owner.get(`/reports/${key}?${q}`);
    expect(r.status, `${key}: ${JSON.stringify(r.body).slice(0, 300)}`).toBe(200);
    return r.body as { rows: Record<string, string | number | null>[] };
  };

  beforeAll(async () => {
    await resetDatabase();
    app = await createTestApp();
    const s = await setupOwner(app);
    owner = s.client;
    branchId = s.branchId;
    for (const [k, name, hireDate, extra] of [
      ['old', 'قديم', '2025-03-01', {}],
      ['july', 'جديد يوليو', '2026-07-15', {}],
      ['few', 'رصيد قليل', '2025-01-01', { annualLeaveDays: 2 }],
    ] as const) {
      const r = await owner.post('/employees', { name, branchId, hireDate, baseSalary: '3000', ...extra });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      emp[k] = r.body.id;
    }
  });
  afterAll(async () => {
    await app?.close();
  });

  it('entitlement: the default 21 days, prorated in the hiring year, or the employee’s own number', async () => {
    expect((await owner.get('/settings/payroll.rules')).body.value.annualLeaveDays).toBe(21);
    expect(await balance(emp.old!)).toEqual({ year: 2026, entitlement: 21, taken: 0, remaining: 21 });
    // Hired in July → 6 of 12 months → 10 days (rounded down).
    expect((await balance(emp.july!)).entitlement).toBe(10);
    expect((await balance(emp.july!, 2025)).entitlement).toBe(0);
    expect((await balance(emp.few!)).entitlement).toBe(2);
  });

  it('annual leave days come out of the balance; past the balance they are refused; re-saving a day is not counted twice', async () => {
    expect((await att(emp.few!, '2026-10-05', 'ANNUAL_LEAVE')).status).toBe(200);
    expect((await att(emp.few!, '2026-10-05', 'ANNUAL_LEAVE')).status).toBe(200);
    expect((await att(emp.few!, '2026-10-06', 'ANNUAL_LEAVE')).status).toBe(200);
    expect(await balance(emp.few!)).toMatchObject({ taken: 2, remaining: 0 });
    const over = await att(emp.few!, '2026-10-07', 'ANNUAL_LEAVE');
    expect(over.status).toBe(409);
    expect(over.body.error.code).toBe('LEAVE_BALANCE');
    // Changing a leave day to present gives the day back.
    expect((await att(emp.few!, '2026-10-06', 'PRESENT')).status).toBe(200);
    expect((await balance(emp.few!)).remaining).toBe(1);
    // The balance is per year: 2027 starts again.
    expect((await att(emp.few!, '2027-01-04', 'ANNUAL_LEAVE')).status).toBe(200);
    expect((await balance(emp.few!, 2027)).remaining).toBe(1);
  });

  it('payroll: annual leave is paid and does not use up the monthly days off', async () => {
    const rules = (await owner.get('/settings/payroll.rules')).body.value;
    expect((await owner.put('/settings/payroll.rules', { value: { ...rules, monthlyLeaveDays: 1, absence: { enabled: true, days: 1 }, excessLeave: { enabled: true } } })).status).toBe(200);
    // November: 3 annual leave days and 1 monthly day off (= the allowance) → nothing deducted.
    for (const d of ['2026-11-02', '2026-11-03', '2026-11-04']) expect((await att(emp.old!, d, 'ANNUAL_LEAVE')).status).toBe(200);
    expect((await att(emp.old!, '2026-11-10', 'LEAVE')).status).toBe(200);
    // A second monthly day off is over the allowance → one day deducted (3000 / 30 = 100).
    expect((await att(emp.old!, '2026-11-11', 'LEAVE')).status).toBe(200);
    const run = await owner.post('/payroll/runs', { month: '2026-11', branchId });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const line = run.body.lines.find((l: { employeeId: string }) => l.employeeId === emp.old);
    expect(line).toMatchObject({ baseSalary: '3000.00', deductions: '100.00', netPay: '2900.00' });
    expect(line.breakdown.attendance).toMatchObject({ leave: 2, annualLeave: 3 });
  });

  it('reports: leave balances, advances outstanding, and expenses charged to employees', async () => {
    const leave = await report('hr.leaveBalances', 'from=2026-01-01&to=2026-12-31');
    const byName = (n: string) => leave.rows.find((r) => r.name === n)!;
    expect(byName('قديم')).toMatchObject({ entitlement: 21, taken: 3, remaining: 18 });
    expect(byName('جديد يوليو')).toMatchObject({ entitlement: 10, taken: 0 });
    expect(byName('رصيد قليل')).toMatchObject({ entitlement: 2, taken: 1, remaining: 1 });

    const accounts = (await owner.get('/treasury/accounts')).body as { id: string; type: string; isDefault: boolean }[];
    const box = accounts.find((a) => a.type === 'CASH_BOX' && a.isDefault)!.id;
    await owner.post('/treasury/vouchers', { type: 'DEPOSIT', purpose: 'CAPITAL', toAccountId: box, amount: '5000', description: 'رأس مال' });
    const adv = await owner.post('/payroll/adjustments', { employeeId: emp.july, type: 'ADVANCE', amount: '400', effectiveMonth: '2026-12', reason: 'سلفة', accountId: box });
    expect(adv.status, JSON.stringify(adv.body)).toBe(201);
    const advances = await report('hr.advances', 'from=2026-12-01&to=2026-12-31');
    expect(advances.rows).toEqual([expect.objectContaining({ name: 'جديد يوليو', given: '400.00', recovered: '0.00', closing: '400.00' })]);

    const cat = ((await owner.get('/expense-categories')).body as { id: string }[])[0]!.id;
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
    for (const amount of ['120', '80']) {
      expect((await owner.post('/expenses', { categoryId: cat, accountId: box, amount, expenseDate: today, description: 'مواصلات', employeeId: emp.old, approveNow: true })).status).toBe(201);
    }
    // A pending one is not counted.
    await owner.post('/expenses', { categoryId: cat, accountId: box, amount: '999', expenseDate: today, description: 'معلق', employeeId: emp.old });
    const exp = await report('hr.employeeExpenses', `from=${today}&to=${today}`);
    expect(exp.rows).toEqual([expect.objectContaining({ name: 'قديم', count: 2, total: '200.00' })]);
  });
});
