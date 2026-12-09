import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, accountBalance } from '../src/finance/ledger';
import { PrismaService } from '../src/prisma/prisma.service';
import { Client, createTestApp, resetDatabase, setupOwner } from './app';

/**
 * Phase 14 — dashboard & reports. Definition of done: every report figure matches the books.
 * One realistic day (purchases, POS sales with discounts, a return, a delivered shipping order, an expense)
 * then each report total is compared with the ledger account it summarises.
 */
describe('reports & dashboard', () => {
  let app: INestApplication;
  let owner: Client;
  let prisma: PrismaService;
  let deviceId: string;
  let mainBox: string;
  const m: Record<string, string> = {};
  const v: Record<string, string> = {};

  const ledger = async (code: string) => Number(await accountBalance(prisma, code));
  const report = async (c: Client, key: string, q = '') => {
    const r = await c.get(`/reports/${key}${q ? `?${q}` : ''}`);
    expect(r.status, `${key}: ${JSON.stringify(r.body).slice(0, 300)}`).toBe(200);
    return r.body as { columns: { key: string }[]; rows: Record<string, string | number | null>[]; totals: Record<string, string | number> };
  };
  const sell = (body: object) => owner.post('/pos/invoices', body).set('X-Device-Id', deviceId).set('Idempotency-Key', randomUUID());
  const total = (r: { totals: Record<string, string | number> }, k: string) => Number(r.totals[k] ?? 0);

  async function makeUser(username: string, roleKey: string) {
    const roles = (await owner.get('/roles')).body as { id: string; key: string }[];
    const branches = await owner.get('/branches');
    const u = await owner.post('/users', { username, displayName: username, password: 'Temp1234pass', roleIds: [roles.find((r) => r.key === roleKey)!.id], branchIds: [branches.body[0].id] });
    await prisma.user.update({ where: { id: u.body.id }, data: { mustChangePassword: false } });
    const c = new Client(app);
    await c.login(username, 'Temp1234pass');
    return c;
  }

  beforeAll(async () => {
    await resetDatabase();
    app = await createTestApp();
    prisma = app.get(PrismaService);
    owner = (await setupOwner(app)).client;
    for (const pm of (await owner.get('/pos/payment-methods')).body) m[pm.kind] = pm.id;
    mainBox = (await prisma.financialAccount.findFirstOrThrow({ where: { type: 'CASH_BOX', isDefault: true } })).id;
    await owner.post('/treasury/vouchers', { type: 'DEPOSIT', purpose: 'CAPITAL', toAccountId: mainBox, amount: '5000', description: 'رأس مال' });

    const cat = await owner.post('/categories', { nameAr: 'مكياج' });
    const a = await owner.post('/products', { nameAr: 'روج', categoryId: cat.body?.id, purchaseCost: '50', salePrice: '100', maxDiscountPercent: '50', variants: [{ openingStock: [{ quantity: 20 }] }] });
    const b = await owner.post('/products', { nameAr: 'كريم', purchaseCost: '80', salePrice: '150', minStock: 15, maxDiscountPercent: '50', variants: [{ openingStock: [{ quantity: 10 }] }] });
    const c = await owner.post('/products', { nameAr: 'مناديل', purchaseCost: '10', salePrice: '20', variants: [{ openingStock: [{ quantity: 5 }] }] });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    v.a = a.body.variants[0].id;
    v.b = b.body.variants[0].id;
    v.c = c.body.variants[0].id;

    // Purchasing: supplier with an opening balance, a received invoice at a different cost, a part payment.
    const s = await owner.post('/suppliers', { name: 'مورد التجميل', phone: '01011112222', openingBalance: '1000' });
    const p = await owner.post('/purchases', { supplierId: s.body.id, purchaseDate: '2026-12-01', items: [{ variantId: v.a, quantity: 5, unitCost: '62' }] });
    expect((await owner.post(`/purchases/${p.body.id}/receive`, {})).status).toBeLessThan(300);
    expect((await owner.post(`/purchases/${p.body.id}/payments`, { accountId: mainBox, amount: '300' })).status).toBeLessThan(300);

    // Selling at the till: discounts, split methods, a return.
    deviceId = (await owner.post('/devices', { code: 'C1', name: 'كاشير 1' })).body.id;
    await owner.post('/shifts/open', { countedCash: '0' }).set('X-Device-Id', deviceId);
    const s1 = await sell({ lines: [{ variantId: v.a, quantity: 3 }], payments: [{ methodId: m.CASH, amount: '300' }] });
    expect(s1.status, JSON.stringify(s1.body)).toBe(201);
    const s2 = await sell({ lines: [{ variantId: v.b, quantity: 1, discount: { type: 'PERCENT', value: '10' } }, { variantId: v.a, quantity: 1 }], invoiceDiscount: { type: 'AMOUNT', value: '15' }, payments: [{ methodId: m.CARD, amount: '220' }] });
    expect(s2.status, JSON.stringify(s2.body)).toBe(201);
    expect((await sell({ lines: [{ variantId: v.c, quantity: 3 }], customer: { name: 'منى', phone: '01012345678' }, payments: [{ methodId: m.INSTAPAY, amount: '60' }] })).status).toBe(201);
    const ret = await owner.post('/returns', { invoiceId: s1.body.id, lines: [{ salesItemId: s1.body.items[0].id, quantity: 1 }], reason: 'لم يعجب العميل' }).set('X-Device-Id', deviceId).set('Idempotency-Key', randomUUID());
    expect(ret.status, JSON.stringify(ret.body)).toBe(201);

    // A shipping order: delivered with a shipping fee, COD owed by the carrier; another still out.
    const company = (await owner.post('/shipping/companies', { name: 'بوسطة' })).body.id;
    for (const [qty, deliver] of [[2, true], [1, false]] as const) {
      const o = await owner.post('/orders', { source: 'PHONE', customerName: 'سارة', phone: '01112223334', governorate: 'القاهرة', address: '12 شارع التحرير، الدقي', shippingFee: '60', items: [{ variantId: v.b, quantity: qty }] });
      expect(o.status, JSON.stringify(o.body)).toBe(201);
      await owner.post(`/orders/${o.body.id}/confirm`, {});
      expect((await owner.post(`/orders/${o.body.id}/ship`, { shippingCompanyId: company })).status).toBeLessThan(300);
      if (deliver) expect((await owner.post(`/orders/${o.body.id}/deliver`, {})).status).toBeLessThan(300);
    }

    // An approved expense.
    const cats = (await owner.get('/expense-categories')).body as { id: string }[];
    expect((await owner.post('/expenses', { categoryId: cats[0]!.id, accountId: mainBox, amount: '500', expenseDate: new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' }), description: 'إيجار الشهر', approveNow: true })).status).toBe(201);
  });
  afterAll(async () => {
    await app?.close();
  });

  it('lists only the reports the user may open', async () => {
    const all = (await owner.get('/reports')).body as { key: string }[];
    expect(all.length).toBeGreaterThanOrEqual(25);
    const keeper = await makeUser('keeper', 'INVENTORY_MANAGER');
    const mine = ((await keeper.get('/reports')).body as { key: string }[]).map((r) => r.key);
    expect(mine).toContain('sales.daily');
    expect(mine).not.toContain('finance.cashFlow');
    expect(mine).toContain('inventory.valuation'); // holds the cost permission
    expect((await keeper.get('/reports/finance.cashFlow')).status).toBe(403);
    // No profit permission: cost and profit columns are not even sent.
    const daily = await report(keeper, 'sales.daily');
    expect(daily.columns.map((c) => c.key)).not.toContain('profit');
    expect(daily.rows.every((r) => !('cost' in r))).toBe(true);
    const cashier = await makeUser('cashier1', 'CASHIER');
    expect((await cashier.get('/reports')).status).toBe(403);
  });

  it('sales match the ledger: sales 4100, returns 4110, shipping 4200, cost 5100', async () => {
    const d = await report(owner, 'sales.daily');
    expect(total(d, 'net')).toBeCloseTo(-(await ledger(ACCOUNTS.SALES)), 2);
    expect(total(d, 'returns')).toBeCloseTo(await ledger(ACCOUNTS.SALES_RETURNS), 2);
    expect(total(d, 'shipping')).toBeCloseTo(-(await ledger(ACCOUNTS.SHIPPING_REVENUE)), 2);
    expect(total(d, 'cost')).toBeCloseTo(await ledger(ACCOUNTS.COGS), 2);
    expect(total(d, 'netSales')).toBeCloseTo(total(d, 'net') - total(d, 'returns'), 2);
    expect(total(d, 'profit')).toBeCloseTo(total(d, 'netSales') - total(d, 'cost'), 2);
    expect(total(d, 'invoices')).toBe(4);
    expect(total(d, 'discounts')).toBeCloseTo(30, 2); // 15 line + 15 invoice

    // Every breakdown adds up to the same totals.
    for (const key of ['sales.byProduct', 'sales.byCategory', 'sales.byBrand']) {
      const r = await report(owner, key);
      expect(total(r, 'sales'), key).toBeCloseTo(total(d, 'net'), 2);
      expect(total(r, 'returns'), key).toBeCloseTo(total(d, 'returns'), 2);
      expect(total(r, 'cost'), key).toBeCloseTo(total(d, 'cost'), 2);
    }
    expect(total(await report(owner, 'sales.byChannel'), 'net')).toBeCloseTo(total(d, 'net'), 2);
    expect(total(await report(owner, 'sales.byHour'), 'net')).toBeCloseTo(total(d, 'net'), 2);
    const product = await report(owner, 'sales.byProduct');
    const rouge = product.rows.find((r) => r.name === 'روج')!;
    expect(rouge).toMatchObject({ qty: 4, returnedQty: 1 });
    expect(rouge._link).toMatch(/^\/products\//);
    expect((await report(owner, 'sales.returns')).rows).toHaveLength(1);
    expect((await report(owner, 'sales.discounts')).rows).toHaveLength(1);
    expect((await report(owner, 'sales.invoices')).rows).toHaveLength(4);
    // Payment methods: what came in through each method (shipping COD is not money yet).
    const pay = await report(owner, 'sales.byPaymentMethod');
    expect(total(pay, 'received')).toBeCloseTo(300 + 220 + 60, 2);
  });

  it('stock value matches account 1200; low stock and movements are listed', async () => {
    const val = await report(owner, 'inventory.valuation');
    expect(total(val, 'value')).toBeCloseTo(await ledger(ACCOUNTS.INVENTORY), 2);
    const low = await report(owner, 'inventory.lowStock');
    expect(low.rows.map((r) => r.name)).toEqual(['كريم']);
    const mv = await report(owner, 'inventory.movements');
    expect(mv.rows.find((r) => r.type === 'بيع')).toMatchObject({ qtyOut: 8 });
  });

  it('cash, expenses, suppliers, carriers and the income statement match their accounts', async () => {
    const cash = await report(owner, 'finance.cashFlow');
    for (const a of await prisma.financialAccount.findMany()) {
      const row = cash.rows.find((r) => r.name === a.name);
      if (Number(a.balance) !== 0) expect(Number(row?.closing), a.name).toBeCloseTo(Number(a.balance), 2);
    }
    const exp = await report(owner, 'finance.expensesByCategory');
    expect(total(exp, 'total')).toBe(500);
    const sup = await report(owner, 'suppliers.balances');
    expect(total(sup, 'closing')).toBeCloseTo(-(await ledger(ACCOUNTS.SUPPLIERS)), 2);
    expect(total(sup, 'closing')).toBeCloseTo(1000 + 310 - 300, 2);
    const car = await report(owner, 'shipping.carriers');
    expect(total(car, 'codDue')).toBeCloseTo(await ledger(ACCOUNTS.CARRIER_RECEIVABLES), 2);
    expect(total(car, 'goods')).toBeCloseTo(await ledger(ACCOUNTS.GOODS_WITH_CARRIERS), 2);
    expect(total(await report(owner, 'shipping.ordersByStatus'), 'orders')).toBe(2);

    const inc = await report(owner, 'finance.incomeStatement');
    const net = inc.rows.find((r) => r.name === 'صافي الربح')!;
    const [pl] = await prisma.$queryRaw<{ v: string }[]>`
      SELECT SUM(CASE WHEN a.type = 'REVENUE' THEN l.credit - l.debit ELSE l.credit - l.debit END)::text AS v
      FROM journal_lines l JOIN ledger_accounts a ON a.id = l."ledgerAccountId" WHERE a.type IN ('REVENUE', 'EXPENSE')`;
    expect(Number(net.amount)).toBeCloseTo(Number(pl!.v), 2);
  });

  it('the dashboard shows the same numbers as the reports and the books', async () => {
    const dash = (await owner.get('/dashboard')).body;
    const d = await report(owner, 'sales.daily');
    expect(Number(dash.sales.netSales)).toBeCloseTo(total(d, 'netSales'), 2);
    expect(dash.sales.invoices).toBe(4);
    expect(Number(dash.sales.profit)).toBeCloseTo(total(d, 'profit'), 2);
    expect(Number(dash.cash.total)).toBeCloseTo((await prisma.financialAccount.findMany()).reduce((s, a) => s + Number(a.balance), 0), 2);
    expect(Number(dash.inventory.value)).toBeCloseTo(await ledger(ACCOUNTS.INVENTORY), 2);
    expect(dash.inventory.lowStock).toBe(1);
    expect(Number(dash.payables)).toBeCloseTo(-(await ledger(ACCOUNTS.SUPPLIERS)), 2);
    expect(Number(dash.shipping.codPending)).toBeCloseTo(await ledger(ACCOUNTS.CARRIER_RECEIVABLES), 2);
    expect(dash.shipping.withCarrier).toBe(1);
    expect(Number(dash.expenses.approved)).toBe(500);
    expect(dash.topProducts[0].name).toBeDefined();
    expect(dash.series.length).toBeGreaterThan(0);
    // The previous period is empty: everything happened in this one.
    expect(Number(dash.sales.previous.netSales)).toBe(0);
    // A cashier sees no business figures.
    const cashier = new Client(app);
    await cashier.login('cashier1', 'Temp1234pass');
    const cd = (await cashier.get('/dashboard')).body;
    expect(cd.sales).toBeUndefined();
    expect(cd.cash).toBeUndefined();
  });

  it('exports Excel and CSV (with the export permission) and validates filters', async () => {
    const x = await owner.agent.get('/api/v1/reports/sales.byProduct?format=xlsx').buffer(true);
    expect(x.status).toBe(200);
    expect(x.headers['content-type']).toContain('spreadsheetml');
    const csv = await owner.get('/reports/sales.byProduct?format=csv');
    expect(csv.status).toBe(200);
    expect(csv.text.charCodeAt(0)).toBe(0xfeff);
    expect(csv.text).toContain('صافي المبيعات');
    const keeper = new Client(app);
    await keeper.login('keeper', 'Temp1234pass');
    expect((await keeper.get('/reports/sales.daily?format=csv')).status).toBe(403);
    expect((await owner.get('/reports/nope')).status).toBe(404);
    expect((await owner.get('/reports/sales.daily?from=2026-12-10&to=2026-12-01')).status).toBe(422);
    // A range before anything happened is empty, not an error.
    expect((await report(owner, 'sales.daily', 'from=2020-01-01&to=2020-01-31')).rows).toHaveLength(0);
  });
});
