import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { DEFAULT_ROLES } from '@saadawy/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service';
import { Client, createTestApp, resetDatabase, setupOwner } from './app';

/**
 * Finance gaps (after stage 20): month close (database-enforced), the balance sheet, an expense charged to an
 * employee, cash refunds from a supplier who owes us, and a return on a shipping order after delivery.
 */
describe('finance: close, balance sheet, refunds', () => {
  let app: INestApplication;
  let owner: Client;
  let prisma: PrismaService;
  let branchId: string;
  let mainBox: string;
  let rent: string;
  let employeeId: string;
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });

  const expense = (expenseDate: string, extra: object = {}) =>
    owner.post('/expenses', { categoryId: rent, accountId: mainBox, amount: '100', expenseDate, description: 'مصروف تجربة', ...extra });
  const boxBalance = async () => Number((await prisma.financialAccount.findUniqueOrThrow({ where: { id: mainBox } })).balance);

  beforeAll(async () => {
    await resetDatabase();
    app = await createTestApp();
    prisma = app.get(PrismaService);
    const s = await setupOwner(app);
    owner = s.client;
    branchId = s.branchId;
    const accounts = (await owner.get('/treasury/accounts')).body as { id: string; type: string; isDefault: boolean }[];
    mainBox = accounts.find((a) => a.type === 'CASH_BOX' && a.isDefault)!.id;
    expect((await owner.post('/treasury/vouchers', { type: 'DEPOSIT', purpose: 'CAPITAL', toAccountId: mainBox, amount: '10000', description: 'رأس مال' })).status).toBe(201);
    rent = ((await owner.get('/expense-categories')).body as { id: string }[])[0]!.id;
    employeeId = (await owner.post('/employees', { name: 'سامي', branchId, hireDate: '2026-01-10', baseSalary: '4000' })).body.id;
  });
  afterAll(async () => {
    await app?.close();
  });

  it('balance sheet: assets = liabilities + equity, with this year profit computed from the ledger', async () => {
    const p = await owner.post('/products', { nameAr: 'صابون', purchaseCost: '30', salePrice: '50', variants: [{ openingStock: [{ quantity: 10 }] }] });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    const bs = await owner.get('/ledger/balance-sheet');
    expect(bs.status, JSON.stringify(bs.body)).toBe(200);
    expect(bs.body.balanced).toBe(true);
    expect(bs.body.totalAssets).toBe(bs.body.totalLiabilitiesAndEquity);
    // 10,000 cash + 300 stock; capital 10,000 + opening stock 300 (equity), nothing earned yet.
    expect(bs.body.totalAssets).toBe('10300.00');
    expect(bs.body.profitThisYear).toBe('0.00');
    // An approved expense lowers cash and this year's profit by the same amount.
    expect((await expense(today, { approveNow: true })).status).toBe(201);
    const after = (await owner.get('/ledger/balance-sheet')).body;
    expect(after.totalAssets).toBe('10200.00');
    expect(after.profitThisYear).toBe('-100.00');
    expect(after.balanced).toBe(true);
    // As of a date before everything: empty and balanced.
    const before = (await owner.get('/ledger/balance-sheet?at=2025-12-31')).body;
    expect(before.totalAssets).toBe('0.00');
    expect(before.balanced).toBe(true);
  });

  it('month close: blocked by pending documents, then nothing can be dated inside the closed period (app and database)', async () => {
    // Prepare inside November: a pending expense, a draft payroll run, and a manual entry to reverse later.
    const pending = await expense('2026-11-15');
    expect(pending.status, JSON.stringify(pending.body)).toBe(201);
    const run = await owner.post('/payroll/runs', { month: '2026-11', branchId });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const chart = (await owner.get('/ledger/accounts')).body as { id: string; code: string }[];
    const acc = (code: string) => chart.find((a) => a.code === code)!.id;
    const manual = await owner.post('/ledger/entries', {
      date: '2026-11-05',
      memo: 'تسوية تجربة قبل الإقفال',
      lines: [
        { ledgerAccountId: acc('3200'), debit: '50' },
        { ledgerAccountId: acc('4500'), credit: '50' },
      ],
    });
    expect(manual.status, JSON.stringify(manual.body)).toBe(201);

    const check = (await owner.get('/ledger/periods/check?through=2026-11-30')).body;
    expect(check.ready).toBe(false);
    expect(check.pendingExpenses).toHaveLength(1);
    expect(check.draftPayroll.map((r: { month: string }) => r.month)).toEqual(['2026-11']);
    const notReady = await owner.post('/ledger/periods/close', { through: '2026-11-30' });
    expect(notReady.status).toBe(409);
    expect(notReady.body.error.code).toBe('PERIOD_NOT_READY');

    expect((await owner.post(`/expenses/${pending.body.id}/approve`)).status).toBeLessThan(300);
    const approved = await owner.post(`/payroll/runs/${run.body.id}/approve`);
    expect(approved.status, JSON.stringify(approved.body)).toBeLessThan(300);
    expect((await owner.get('/ledger/periods/check?through=2026-11-30')).body.ready).toBe(true);

    // Today or later cannot be closed.
    expect((await owner.post('/ledger/periods/close', { through: today })).status).toBe(422);
    const closed = await owner.post('/ledger/periods/close', { through: '2026-11-30', note: 'إقفال نوفمبر' });
    expect(closed.status, JSON.stringify(closed.body)).toBe(201);
    expect((await owner.get('/ledger/periods')).body.closedThrough).toBe('2026-11-30');
    expect((await owner.post('/ledger/periods/close', { through: '2026-10-31' })).body.error.code).toBe('ALREADY_CLOSED');

    // Nothing dated on or before the close: expense, manual entry…
    const late = await expense('2026-11-20');
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('PERIOD_CLOSED');
    const lateManual = await owner.post('/ledger/entries', {
      date: '2026-11-30',
      memo: 'قيد متأخر في شهر مقفول',
      lines: [
        { ledgerAccountId: acc('3200'), debit: '10' },
        { ledgerAccountId: acc('4500'), credit: '10' },
      ],
    });
    expect(lateManual.body.error.code).toBe('PERIOD_CLOSED');
    // …and the database refuses it even if the app check were bypassed.
    await expect(
      prisma.journalEntry.create({ data: { number: 'JE-BYPASS', entryDate: new Date('2026-11-10T00:00:00Z'), refType: 'MANUAL', refId: randomUUID(), createdById: randomUUID() } }),
    ).rejects.toThrow(/PERIOD_CLOSED/);
    // A close is never deleted or edited.
    await expect(prisma.$executeRaw`DELETE FROM period_closes`).rejects.toThrow();
    await expect(prisma.$executeRaw`UPDATE period_closes SET "closedThrough" = '2026-10-31'`).rejects.toThrow();

    // Reversing a November entry lands today, so November stays as it was closed.
    const rev = await owner.post(`/ledger/entries/${manual.body.id}/reverse`, { reason: 'خطأ' });
    expect(rev.status, JSON.stringify(rev.body)).toBe(201);
    const revEntry = await prisma.journalEntry.findUniqueOrThrow({ where: { id: rev.body.id } });
    expect(revEntry.entryDate.toISOString().slice(0, 10)).toBe(today);

    // Today's work goes on.
    expect((await expense(today)).status).toBe(201);
  });

  it('only the owner reopens; the reason is audited and the close history kept', async () => {
    expect(DEFAULT_ROLES.ACCOUNTANT!.permissions).toContain('finance.period.close');
    expect(DEFAULT_ROLES.ACCOUNTANT!.permissions).not.toContain('finance.period.reopen');
    const roles = (await owner.get('/roles')).body as { id: string; key: string }[];
    await owner.post('/users', { username: 'acc', displayName: 'المحاسب', password: 'Temp1234pass', roleIds: [roles.find((r) => r.key === 'ACCOUNTANT')!.id], branchIds: [branchId] });
    const accountant = new Client(app);
    await accountant.login('acc', 'Temp1234pass');
    await accountant.post('/auth/change-password', { currentPassword: 'Temp1234pass', newPassword: 'Final5678pass' });
    await accountant.login('acc', 'Final5678pass');
    expect((await accountant.get('/ledger/periods/check?through=2026-11-30')).status).toBe(200);
    expect((await accountant.post('/ledger/periods/reopen', { reason: 'محاولة فتح' })).status).toBe(403);

    expect((await owner.post('/ledger/periods/reopen', { reason: 'ق' })).status).toBe(422);
    const r = await owner.post('/ledger/periods/reopen', { reason: 'فاتورة مورد متأخرة' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ reopened: '2026-11-30', closedThrough: null });
    expect((await expense('2026-11-20')).status).toBe(201);
    const p = (await owner.get('/ledger/periods')).body;
    expect(p.closedThrough).toBeNull();
    expect(p.history[0]).toMatchObject({ closedThrough: '2026-11-30', reopenReason: 'فاتورة مورد متأخرة' });
    expect(await prisma.auditLog.count({ where: { action: { in: ['period.close', 'period.reopen'] } } })).toBe(2);
    expect((await owner.post('/ledger/periods/reopen', { reason: 'مرة تانية' })).body.error.code).toBe('NOT_CLOSED');
  });

  it('an expense can be charged to an employee; unknown employees are refused', async () => {
    const opts = (await owner.get('/expenses/employee-options')).body as { id: string; name: string; baseSalary?: string }[];
    expect(opts.map((o) => o.name)).toContain('سامي');
    expect(opts[0]).not.toHaveProperty('baseSalary');
    const e = await expense(today, { employeeId });
    expect(e.status, JSON.stringify(e.body)).toBe(201);
    expect(e.body.employee).toMatchObject({ id: employeeId, name: 'سامي' });
    const list = (await owner.get('/expenses?pageSize=100')).body.items as { id: string; employee: { name: string } | null }[];
    expect(list.find((x) => x.id === e.body.id)!.employee!.name).toBe('سامي');
    const bad = await expense(today, { employeeId: randomUUID() });
    expect(bad.status).toBe(422);
  });

  it('a supplier who owes us pays back in cash: never more than owed, cash box and balance follow', async () => {
    const owes = await owner.post('/suppliers', { name: 'مورد عليه فلوس', openingBalance: '-200' });
    expect(owes.body.balance).toBe('-200.00');
    const owed = await owner.post('/suppliers', { name: 'مورد لينا عنده', openingBalance: '500' });
    expect((await owner.post(`/suppliers/${owed.body.id}/refunds`, { accountId: mainBox, amount: '10' })).body.error.code).toBe('NOTHING_TO_REFUND');
    expect((await owner.post(`/suppliers/${owes.body.id}/refunds`, { accountId: mainBox, amount: '300' })).body.error.code).toBe('OVER_REFUND');

    const before = await boxBalance();
    const r = await owner.post(`/suppliers/${owes.body.id}/refunds`, { accountId: mainBox, amount: '150', reference: 'إيصال 9' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.number).toMatch(/^SRF-/);
    expect(await boxBalance()).toBeCloseTo(before + 150, 2);
    const s = (await owner.get(`/suppliers/${owes.body.id}`)).body;
    expect(s.balance).toBe('-50.00');
    expect(s.totals).toMatchObject({ payments: '0.00', refunds: '150.00' });
    const pays = (await owner.get(`/suppliers/${owes.body.id}/payments`)).body as { kind: string; amount: string }[];
    expect(pays.map((x) => [x.kind, Number(x.amount)])).toEqual([['REFUND', 150]]);
    // Two refunds at once for the rest: only one fits.
    const both = await Promise.all([
      owner.post(`/suppliers/${owes.body.id}/refunds`, { accountId: mainBox, amount: '50' }),
      owner.post(`/suppliers/${owes.body.id}/refunds`, { accountId: mainBox, amount: '50' }),
    ]);
    expect(both.map((x) => x.status).sort()).toEqual([201, 409]);
    expect((await owner.get(`/suppliers/${owes.body.id}`)).body.balance).toBe('0.00');
    expect((await owner.get('/ledger/balance-sheet')).body.balanced).toBe(true);
  });

  it('a delivered shipping order can be returned later on its invoice, and the order shows it', async () => {
    const p = await owner.post('/products', { nameAr: 'عطر', purchaseCost: '100', salePrice: '250', variants: [{ openingStock: [{ quantity: 5 }] }] });
    const variantId = p.body.variants[0].id;
    const carrier = (await owner.post('/shipping/companies', { name: 'بوسطة' })).body.id;
    const o = await owner.post('/orders', { source: 'PHONE', customerName: 'سارة', phone: '01112223334', governorate: 'القاهرة', address: '12 شارع التحرير، الدقي', shippingFee: '50', items: [{ variantId, quantity: 2 }] });
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    await owner.post(`/orders/${o.body.id}/confirm`, {});
    expect((await owner.post(`/orders/${o.body.id}/ship`, { shippingCompanyId: carrier })).status).toBeLessThan(300);
    const d = await owner.post(`/orders/${o.body.id}/deliver`, {});
    expect(d.status, JSON.stringify(d.body)).toBeLessThan(300);
    const order = (await owner.get(`/orders/${o.body.id}`)).body;
    expect(order.invoice).toMatchObject({ id: d.body.invoiceId, returnedTotal: '0.00', returnable: true });

    // Days later the customer brings one back to the shop: a normal return on that invoice.
    const deviceId = (await owner.post('/devices', { code: 'C1', name: 'كاشير 1' })).body.id;
    expect((await owner.post('/shifts/open', { countedCash: '0' }).set('X-Device-Id', deviceId)).status).toBe(201);
    // Change in the drawer for the refund: a transfer from the main box to this till's box.
    const till = ((await owner.get('/treasury/accounts')).body as { id: string; name: string }[]).find((x) => x.name.includes('كاشير 1'))!.id;
    expect((await owner.post('/treasury/vouchers', { type: 'TRANSFER', fromAccountId: mainBox, toAccountId: till, amount: '500', description: 'فكة للدرج' })).status).toBe(201);
    const inv = (await owner.get(`/invoices/${d.body.invoiceId}`)).body;
    const stockBefore = (await prisma.inventoryBalance.aggregate({ where: { variantId }, _sum: { onHand: true } }))._sum?.onHand;
    const ret = await owner
      .post('/returns', { invoiceId: inv.id, lines: [{ salesItemId: inv.items[0].id, quantity: 1 }], reason: 'المقاس مش مناسب' })
      .set('X-Device-Id', deviceId)
      .set('Idempotency-Key', randomUUID());
    expect(ret.status, JSON.stringify(ret.body)).toBe(201);
    expect(ret.body.refundTotal).toBe('250.00');
    expect((await prisma.inventoryBalance.aggregate({ where: { variantId }, _sum: { onHand: true } }))._sum?.onHand).toBe((stockBefore ?? 0) + 1);
    const after = (await owner.get(`/orders/${o.body.id}`)).body;
    expect(after.invoice).toMatchObject({ returnedTotal: '250.00', returnable: true });
    expect((await owner.get('/ledger/balance-sheet')).body.balanced).toBe(true);
  });
});
