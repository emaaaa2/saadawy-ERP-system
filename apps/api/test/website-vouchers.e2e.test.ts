import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, accountBalance } from '../src/finance/ledger';
import { PrismaService } from '../src/prisma/prisma.service';
import { SyncService } from '../src/sync/sync.service';
import { FakeWebsite, type WebsiteOrder } from '../src/sync/website.adapter';
import { Client, createTestApp, resetDatabase, setupOwner } from './app';

/**
 * Step 7 — one voucher, two places. Whatever order things happen in (offline, crash half-way, cancelled orders), a voucher
 * is spent once, and what the books owe on vouchers is exactly the value of the ones still active.
 */
describe('vouchers on the website', () => {
  let app: INestApplication;
  let owner: Client;
  let prisma: PrismaService;
  let site: FakeWebsite;
  let deviceId: string;
  let company: string;
  let variant: string;
  let code: number;
  let cashId: string;
  let n = 0;

  const plusDays = (d: number) => new Date(Date.parse(`${new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' })}T00:00:00Z`) + d * 86_400_000).toISOString().slice(0, 10);
  const issue = async (amount: string) => {
    const r = await owner.post('/vouchers', { customer: { name: 'منى', phone: '01012345678' }, amount, expiresAt: plusDays(30) });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body as { id: string; code: string };
  };
  const sell = (voucherCode: string, cash: string, quantity = 1) =>
    owner.post('/pos/invoices', { lines: [{ variantId: variant, quantity }], voucherCode, payments: Number(cash) ? [{ methodId: cashId, amount: cash }] : [] }).set('X-Device-Id', deviceId).set('Idempotency-Key', randomUUID());
  const run = async () => (await owner.post('/sync/run')).body;
  const row = (c: string) => prisma.purchaseVoucher.findUniqueOrThrow({ where: { code: c } });
  /** What the website does at checkout: takes the voucher and saves the order in one step. */
  const siteOrder = (voucher: string | null, quantity = 1, extra: Partial<WebsiteOrder> = {}) => {
    const number = `SDW-7000${String(++n).padStart(4, '0')}`;
    const gross = 300 * quantity + 50;
    const v = voucher ? site.vouchers.get(voucher) : null;
    if (voucher && v?.status !== 'active') throw new Error('website refused the voucher');
    const amount = v ? Math.min(v.amount, gross) : 0;
    if (v) Object.assign(v, { status: 'used', used_in: 'website', order_number: number });
    site.orders.push({
      order_number: number, customer_name: 'هبة علي', phone: '01098765432', governorate: 'القاهرة', address: '10 شارع النيل، المعادي', payment_method: 'cod',
      items: [{ sku: String(code), name: 'بارفان', price: 300, sale_price: null, quantity }],
      total: gross - amount, discount: 0, shipping_fee: 50, coupon_code: null, voucher_code: voucher, voucher_amount: amount || null, status: 'pending', created_at: new Date().toISOString(), ...extra,
    });
    return number;
  };
  const erpOrder = (number: string) => prisma.shippingOrder.findUniqueOrThrow({ where: { externalOrderId: number }, include: { items: true } });

  async function expectBooks() {
    const [tb] = await prisma.$queryRaw<{ d: string; c: string }[]>`SELECT SUM(debit)::text d, SUM(credit)::text c FROM journal_lines`;
    expect(tb!.d).toBe(tb!.c);
    const active = Number((await prisma.purchaseVoucher.aggregate({ where: { status: 'ACTIVE' }, _sum: { amount: true } }))._sum.amount ?? 0);
    expect(-Number(await accountBalance(prisma, ACCOUNTS.PURCHASE_VOUCHERS))).toBeCloseTo(active, 2);
    // Deposits held = what open orders were paid in advance (money and vouchers).
    const held = await prisma.shippingOrder.findMany({ select: { prepaidAmount: true, depositApplied: true } });
    expect(-Number(await accountBalance(prisma, ACCOUNTS.CUSTOMER_DEPOSITS))).toBeCloseTo(held.reduce((s, o) => s + Number(o.prepaidAmount) - Number(o.depositApplied), 0), 2);
  }

  beforeAll(async () => {
    await resetDatabase();
    app = await createTestApp();
    prisma = app.get(PrismaService);
    site = new FakeWebsite();
    app.get(SyncService).setAdapter(site);
    owner = (await setupOwner(app)).client;
    cashId = (await owner.get('/pos/payment-methods')).body.find((m: { kind: string }) => m.kind === 'CASH').id;
    const p = await owner.post('/products', { nameAr: 'بارفان', purchaseCost: '100', salePrice: '300', publishOnWebsite: true, variants: [{ openingStock: [{ quantity: 60 }] }] });
    variant = p.body.variants[0].id;
    code = p.body.code;
    company = (await owner.post('/shipping/companies', { name: 'شركة شحن', code: 'TST' })).body.id;
    deviceId = (await owner.post('/devices', { code: 'C1', name: 'كاشير 1' })).body.id;
    await owner.post('/shifts/open', { countedCash: '0' }).set('X-Device-Id', deviceId);
  });
  afterAll(async () => {
    await app?.close();
  });

  it('switched off: nothing reaches the website; switching it on needs website orders, then sends every active voucher', async () => {
    const v = await issue('100');
    const sw = (await owner.get('/settings/sync.website')).body.value;
    expect(sw.vouchers).toBe(false);
    await owner.put('/settings/sync.website', { value: { ...sw, enabled: true } });
    await run();
    expect(site.vouchers.size).toBe(0);
    // Not on the website: the shop does not need internet for it.
    site.online = false;
    expect((await sell(v.code, '200')).status).toBe(201);
    site.online = true;

    expect((await owner.put('/settings/sync.website', { value: { ...sw, enabled: true, pullOrders: false, vouchers: true } })).status).toBe(422);
    const v2 = await issue('120');
    expect((await owner.put('/settings/sync.website', { value: { ...sw, enabled: true, vouchers: true } })).status).toBe(200);
    await run();
    expect([...site.vouchers.values()]).toEqual([{ code: v2.code, amount: 120, expires_on: plusDays(30), status: 'active' }]);
    expect((await row(v.code)).websiteState).toBeNull(); // used before: the website never hears of it
    await expectBooks();
  });

  it('used in the shop → refused on the website; used on the website → refused in the shop, even before the order arrives', async () => {
    const a = await issue('100');
    const b = await issue('100');
    await run();
    expect((await sell(a.code, '200')).status).toBe(201);
    expect(site.vouchers.get(a.code)!.status).toBe('held'); // out of the website before the sale was even saved
    expect(() => siteOrder(a.code)).toThrow();
    await run();
    expect(site.vouchers.get(a.code)).toMatchObject({ status: 'used', used_in: 'shop' });
    expect(site.vouchers.get(a.code)!.invoice_number).toBeTruthy();

    const number = siteOrder(b.code);
    const refused = await sell(b.code, '200');
    expect(refused.status).toBe(409);
    expect(refused.body.code ?? refused.body.error?.code).toBe('VOUCHER_USED');
    expect((await owner.post(`/vouchers/${b.id}/cancel`, { reason: 'تجربة' })).status).toBe(409);
    await run();
    const o = await erpOrder(number);
    expect(o).toMatchObject({ status: 'CONFIRMED', collectionStatus: 'PARTIALLY_PAID', internalNotes: null });
    expect([o.grandTotal, o.prepaidAmount, o.voucherApplied, o.codAmount].map((x) => x.toFixed(2))).toEqual(['350.00', '100.00', '100.00', '250.00']);
    expect(await row(b.code)).toMatchObject({ status: 'USED', websiteState: 'closed', websiteOrder: number });
    const list = await owner.get('/vouchers').query({ q: b.code });
    expect(list.body.items[0].usedOnOrder).toMatchObject({ number: o.number });
    // Voucher value is never handed out as money.
    expect((await owner.get(`/orders/${o.id}`)).body.refundable).toBe('0.00');
    expect((await owner.post(`/orders/${o.id}/refunds`, { methodId: cashId, amount: '50' })).status).toBe(409);
    await expectBooks();
  });

  it('no internet: a voucher the website knows waits; a sale that fails gives the voucher back to the website', async () => {
    const v = await issue('100');
    await run();
    site.online = false;
    const off = await sell(v.code, '200');
    expect(off.status).toBe(503);
    expect((await row(v.code)).status).toBe('ACTIVE');
    site.online = true;
    // Taken out of the website, then the sale fails (not enough stock).
    expect((await sell(v.code, '299900', 1000)).status).toBe(409);
    expect(site.vouchers.get(v.code)!.status).toBe('held');
    await run();
    expect(site.vouchers.get(v.code)!.status).toBe('held'); // the till may still be busy with it
    await prisma.purchaseVoucher.update({ where: { id: v.id }, data: { websiteHeldAt: new Date(Date.now() - 180_000) } });
    await run();
    expect(site.vouchers.get(v.code)!.status).toBe('active');
    expect((await row(v.code)).websiteState).toBe('active');
    expect((await sell(v.code, '200')).status).toBe(201);
    await expectBooks();
  });

  it('two tills and the website at the same moment: exactly one gets it', async () => {
    for (let i = 0; i < 5; i++) {
      const v = await issue('100');
      await run();
      const web = (async () => {
        await new Promise((r) => setTimeout(r, i * 4));
        try {
          return siteOrder(v.code) ? 1 : 0;
        } catch {
          return 0;
        }
      })();
      const [w, ...tills] = await Promise.all([web, sell(v.code, '200'), sell(v.code, '200')]);
      expect(w + tills.filter((r) => r.status === 201).length, `round ${i}`).toBe(1);
      await run();
      expect((await row(v.code)).status).toBe('USED');
    }
    await expectBooks();
  });

  it('a cancelled or refused order gives the voucher back in full, usable in both places', async () => {
    const v = await issue('500'); // worth more than the order: 150 would be lost
    await run();
    let number = siteOrder(v.code);
    await run();
    let o = await erpOrder(number);
    expect(o).toMatchObject({ collectionStatus: 'PAID' });
    expect((await row(v.code)).forfeitedAmount!.toFixed(2)).toBe('150.00');
    await expectBooks();
    expect((await owner.post(`/orders/${o.id}/cancel`, { reason: 'العميل غيّر رأيه' })).status).toBeLessThan(300);
    expect(await row(v.code)).toMatchObject({ status: 'ACTIVE', websiteState: 'release', usedAmount: null });
    await expectBooks();
    await run();
    expect(site.vouchers.get(v.code)).toMatchObject({ status: 'active', order_number: null });

    number = siteOrder(v.code);
    await run();
    o = await erpOrder(number);
    expect((await owner.post(`/orders/${o.id}/ship`, { shippingCompanyId: company })).status).toBeLessThan(300);
    expect((await owner.post(`/orders/${o.id}/reject`, {})).status).toBeLessThan(300);
    // Straight to the till, before the website was told: it is given back there first, then taken again.
    const s = await sell(v.code, '100', 2);
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    await run();
    expect(site.vouchers.get(v.code)).toMatchObject({ status: 'used', used_in: 'shop' });
    await expectBooks();
  });

  it('delivery collects only the rest; what was not delivered, or is returned later, comes back as a voucher', async () => {
    const v = await issue('600');
    await run();
    const number = siteOrder(v.code, 2); // 650: the voucher pays 600
    await run();
    const o = await erpOrder(number);
    await owner.post(`/orders/${o.id}/ship`, { shippingCompanyId: company });
    const d = await owner.post(`/orders/${o.id}/deliver`, { items: [{ itemId: o.items[0]!.id, quantity: 1 }] });
    expect(d.status, JSON.stringify(d.body)).toBeLessThan(300); // delivered 350 of 650: 250 too much
    expect((await row(d.body.voucherCode)).amount.toFixed(2)).toBe('250.00');
    const inv = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: d.body.invoiceId }, include: { items: true } });
    expect([inv.grandTotal, inv.voucherApplied, inv.paidTotal].map((x) => x.toFixed(2))).toEqual(['350.00', '350.00', '0.00']);
    expect((await prisma.shippingOrder.findUniqueOrThrow({ where: { id: o.id } })).codDue.toFixed(2)).toBe('0.00');
    await expectBooks();
    const r = await owner.post('/returns', { invoiceId: inv.id, lines: [{ salesItemId: inv.items[0]!.id, quantity: 1 }], reason: 'رجّعها' }).set('X-Device-Id', deviceId).set('Idempotency-Key', randomUUID());
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ cashRefund: '0.00', voucherRefund: '300.00' });
    await run();
    expect(site.vouchers.get(r.body.voucherCode)!.status).toBe('active');
    await expectBooks();
  });

  it('news that arrives late: used on its last day and expired here since; or not good at all → a person decides', async () => {
    const v = await issue('100');
    await run();
    const number = siteOrder(v.code);
    await prisma.purchaseVoucher.update({ where: { id: v.id }, data: { expiresAt: new Date(`${plusDays(-1)}T00:00:00Z`) } });
    expect((await owner.get(`/vouchers/code/${v.code}`)).body.status).toBe('EXPIRED');
    await run();
    expect((await erpOrder(number)).voucherApplied.toFixed(2)).toBe('100.00');
    expect((await row(v.code)).status).toBe('USED');
    await expectBooks();

    site.vouchers.set('SV-AAAA-BBBB', { code: 'SV-AAAA-BBBB', amount: 80, expires_on: plusDays(3), status: 'active' });
    const bad = siteOrder('SV-AAAA-BBBB');
    await run();
    const o = await erpOrder(bad);
    expect(o).toMatchObject({ status: 'CONFLICT' });
    expect(o.prepaidAmount.toFixed(2)).toBe('0.00');
    const c = (await owner.get('/sync/conflicts')).body;
    expect(c.orders.find((x: { externalOrderId: string }) => x.externalOrderId === bad).reason).toContain('SV-AAAA-BBBB');
    await expectBooks();
  });
});
