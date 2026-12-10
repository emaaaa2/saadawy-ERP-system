import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service';
import { Client, createTestApp, resetDatabase, setupOwner } from './app';

/**
 * Extra reports (after stage 20): period comparison by branch, sales by weekday, lapsed customers,
 * purchases by supplier, and supplier aging (oldest debt paid first, opening balance counted as 90+).
 */
describe('extra reports', () => {
  let app: INestApplication;
  let owner: Client;
  let prisma: PrismaService;
  let branchId: string;
  let ownerId: string;
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
  const shift = (n: number) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  const report = async (key: string, q = '') => {
    const r = await owner.get(`/reports/${key}${q ? `?${q}` : ''}`);
    expect(r.status, `${key}: ${JSON.stringify(r.body).slice(0, 300)}`).toBe(200);
    return r.body as { rows: Record<string, string | number | null>[] };
  };
  const invoice = (total: string, postedAt: string, extra: object = {}) =>
    prisma.salesInvoice.create({ data: { number: `INV-T-${randomUUID().slice(0, 8)}`, idempotencyKey: randomUUID(), branchId, createdById: ownerId, status: 'POSTED', subtotal: total, grandTotal: total, postedAt: new Date(postedAt), ...extra } });

  beforeAll(async () => {
    await resetDatabase();
    app = await createTestApp();
    prisma = app.get(PrismaService);
    const s = await setupOwner(app);
    owner = s.client;
    branchId = s.branchId;
    ownerId = (await prisma.user.findFirstOrThrow({ where: { username: 'owner' } })).id;
  });
  afterAll(async () => {
    await app?.close();
  });

  it('period comparison: the same-length period just before, per branch', async () => {
    await invoice('1000', '2026-11-07T10:00:00Z', { costTotal: '600' });
    await invoice('500', '2026-11-14T10:00:00Z', { costTotal: '200' });
    await invoice('1000', '2026-10-15T10:00:00Z', { costTotal: '500' });
    const r = await report('sales.periodCompare', 'from=2026-11-01&to=2026-11-30');
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ netSales: '1500.00', prevNetSales: '1000.00', salesChange: '50.0', invoices: 2, prevInvoices: 1, profit: '700.00', prevProfit: '500.00', profitChange: '40.0' });
  });

  it('sales by weekday: Saturday first, average per trading day', async () => {
    const r = await report('sales.byWeekday', 'from=2026-11-01&to=2026-11-30');
    // 7 and 14 November 2026 are both Saturdays.
    expect(r.rows).toEqual([expect.objectContaining({ day: 'السبت', days: 2, invoices: 2, net: '1500.00', perDay: '750.00' })]);
  });

  it('lapsed customers: bought before, nothing in the last N days', async () => {
    const old = await owner.post('/customers', { name: 'عميلة قديمة', phone: '01011112223' });
    const fresh = await owner.post('/customers', { name: 'عميلة جديدة', phone: '01011112224' });
    expect(old.status, JSON.stringify(old.body)).toBe(201);
    await invoice('300', `${shift(-55)}T10:00:00Z`, { customerId: old.body.id });
    await invoice('200', new Date().toISOString(), { customerId: fresh.body.id });
    const r = await report('customers.inactive', 'days=30');
    expect(r.rows).toEqual([expect.objectContaining({ name: 'عميلة قديمة', invoices: 1, net: '300.00', daysSince: 55 })]);
  });

  it('purchases by supplier and supplier aging', async () => {
    const box = (await prisma.financialAccount.findFirstOrThrow({ where: { type: 'CASH_BOX', isDefault: true } })).id;
    await owner.post('/treasury/vouchers', { type: 'DEPOSIT', purpose: 'CAPITAL', toAccountId: box, amount: '5000', description: 'رأس مال' });
    const product = await owner.post('/products', { nameAr: 'روج', purchaseCost: '50', salePrice: '100', variants: [{}] });
    expect(product.status, JSON.stringify(product.body)).toBe(201);
    const variantId = product.body.variants[0].id;
    const sup = await owner.post('/suppliers', { name: 'مورد التجميل', phone: '01011112222', openingBalance: '1000' });
    expect(sup.status, JSON.stringify(sup.body)).toBe(201);
    // Old invoice due 45 days ago (500), newer one not due yet (300); 300 paid.
    const buy = async (purchaseDate: string, dueDate: string, quantity: number) => {
      const p = await owner.post('/purchases', { supplierId: sup.body.id, purchaseDate, dueDate, items: [{ variantId, quantity, unitCost: '100' }] });
      expect(p.status, JSON.stringify(p.body)).toBe(201);
      expect((await owner.post(`/purchases/${p.body.id}/receive`, {})).status).toBeLessThan(300);
      return p.body.id as string;
    };
    const a = await buy(shift(-75), shift(-45), 5);
    await buy(shift(-10), shift(20), 3);
    expect((await owner.post(`/purchases/${a}/payments`, { accountId: box, amount: '300' })).status).toBeLessThan(300);

    const by = await report('purchasing.bySupplier', `from=${shift(-90)}&to=${today}`);
    expect(by.rows).toEqual([expect.objectContaining({ name: 'مورد التجميل', invoices: 2, received: '800.00', paid: '300.00', remaining: '500.00' })]);

    // Owed 1000 + 800 − 300 = 1500: newest first → 300 not due, 500 in 31–60, the rest (opening balance) 90+.
    const aging = await report('suppliers.aging');
    expect(aging.rows).toEqual([expect.objectContaining({ name: 'مورد التجميل', balance: '1500.00', notDue: '300.00', d30: '0.00', d60: '500.00', d90: '0.00', over90: '700.00' })]);
  });
});
