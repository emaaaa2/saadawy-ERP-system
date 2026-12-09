import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, accountBalance } from '../src/finance/ledger';
import { PrismaService } from '../src/prisma/prisma.service';
import { MAX_ATTEMPTS, SyncService } from '../src/sync/sync.service';
import { FakeWebsite, type WebsiteOrder } from '../src/sync/website.adapter';
import { Client, createTestApp, resetDatabase, setupOwner } from './app';

/**
 * Phase 16 — website sync. Definition of done:
 * (1) the internet drops and comes back: nothing is lost, nothing is sent twice, the website ends with the ERP numbers;
 * (2) a website order and a shop sale race for the last unit: never oversold, the order waits as a conflict.
 * The website is an in-memory fake that can go offline; the real Supabase adapter shares the same interface.
 */
describe('website sync', () => {
  let app: INestApplication;
  let owner: Client;
  let prisma: PrismaService;
  let sync: SyncService;
  let site: FakeWebsite;
  let deviceId: string;
  const m: Record<string, string> = {};
  const v: Record<string, string> = {};
  const code: Record<string, number> = {};
  let siteColour: string;

  const sell = (variantId: string, quantity: number, amount: string) =>
    owner.post('/pos/invoices', { lines: [{ variantId, quantity }], payments: [{ methodId: m.CASH, amount }] }).set('X-Device-Id', deviceId).set('Idempotency-Key', randomUUID());
  const run = async () => {
    const r = await owner.post('/sync/run');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body;
  };
  const status = async () => (await owner.get('/sync/status')).body;
  const pendingFor = (variantId: string) => prisma.outboxEvent.count({ where: { aggregateId: variantId, status: { in: ['PENDING', 'FAILED', 'PROCESSING'] } } });
  const order = (n: string, items: WebsiteOrder['items'], extra: Partial<WebsiteOrder> = {}): WebsiteOrder => ({
    order_number: n,
    customer_name: 'هبة علي',
    phone: '01098765432',
    governorate: 'القاهرة',
    address: '10 شارع النيل، المعادي',
    payment_method: 'cod',
    items,
    total: items.reduce((a, i) => a + (i.sale_price ?? i.price) * i.quantity, 0) + 50,
    discount: 0,
    shipping_fee: 50,
    coupon_code: null,
    status: 'pending',
    created_at: new Date().toISOString(),
    ...extra,
  });

  beforeAll(async () => {
    await resetDatabase();
    app = await createTestApp();
    prisma = app.get(PrismaService);
    sync = app.get(SyncService);
    site = new FakeWebsite();
    owner = (await setupOwner(app)).client;
    for (const pm of (await owner.get('/pos/payment-methods')).body) m[pm.kind] = pm.id;
    const a = await owner.post('/products', { nameAr: 'سيروم فيتامين سي', purchaseCost: '100', salePrice: '250', publishOnWebsite: true, variants: [{ openingStock: [{ quantity: 5 }] }] });
    const last = await owner.post('/products', { nameAr: 'عطر محدود', purchaseCost: '300', salePrice: '600', publishOnWebsite: true, variants: [{ openingStock: [{ quantity: 1 }] }] });
    const colours = await owner.post('/products', { nameAr: 'روج مات', purchaseCost: '40', salePrice: '120', publishOnWebsite: true, variants: [{ nameAr: 'أحمر 05', openingStock: [{ quantity: 4 }] }, { nameAr: 'نود 02', openingStock: [{ quantity: 2 }] }] });
    const hidden = await owner.post('/products', { nameAr: 'منتج داخلي', purchaseCost: '10', salePrice: '20', variants: [{ openingStock: [{ quantity: 9 }] }] });
    for (const [k, r] of Object.entries({ a, last, colours, hidden })) {
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      v[k] = r.body.variants[0].id;
      code[k] = r.body.code;
    }
    v.nude = colours.body.variants[1].id;
    siteColour = randomUUID();
    await prisma.productVariant.update({ where: { id: v.colours }, data: { websiteVariantId: siteColour } });
    await prisma.productVariant.update({ where: { id: v.nude }, data: { websiteVariantId: randomUUID() } });
    deviceId = (await owner.post('/devices', { code: 'C1', name: 'كاشير 1' })).body.id;
    await owner.post('/shifts/open', { countedCash: '0' }).set('X-Device-Id', deviceId);
  });
  afterAll(async () => {
    await app?.close();
  });

  it('every stock change of a published item is queued in the same transaction, coalesced per item', async () => {
    // Opening stock already queued the three published products' variants; the unpublished one is never queued.
    expect(await pendingFor(v.a)).toBe(1);
    expect(await pendingFor(v.colours)).toBe(1);
    expect(await pendingFor(v.hidden)).toBe(0);
    for (let n = 0; n < 3; n++) expect((await sell(v.a, 1, '250')).status).toBe(201);
    expect(await pendingFor(v.a)).toBe(1); // three sales, still one event: the latest number is what gets sent
    // A rolled-back sale (not enough stock) queues nothing new and changes nothing.
    expect((await sell(v.a, 99, '24750')).status).toBe(409);
    expect(await pendingFor(v.a)).toBe(1);

    // Not configured / switched off: the queue keeps everything, nothing is sent.
    sync.setAdapter(null);
    expect((await owner.post('/sync/run')).status).toBe(409);
    sync.setAdapter(site);
    expect((await run()).skipped).toBe('DISABLED');
    expect(site.calls).toBe(0);
    const s = await status();
    expect(s).toMatchObject({ configured: true, active: false });
    expect(s.queue.pending).toBeGreaterThanOrEqual(4);
  });

  it('internet drops and comes back: nothing lost, no attempt burned, website ends with the ERP numbers', async () => {
    const sw = (await owner.get('/settings/sync.website')).body.value;
    expect((await owner.put('/settings/sync.website', { value: { ...sw, enabled: true } })).status).toBe(200);

    site.online = false;
    const r1 = await run();
    expect(r1.online).toBe(false);
    expect((await status()).online).toBe(false);
    expect((await status()).lastError).toContain('اتصال');
    // Keep selling while offline.
    expect((await sell(v.a, 1, '250')).status).toBe(201);
    expect((await sell(v.colours, 1, '120')).status).toBe(201);
    const r2 = await run();
    expect(r2.online).toBe(false);
    expect(await prisma.outboxEvent.count({ where: { attempts: { gt: 0 } } })).toBe(0);
    expect(await pendingFor(v.a)).toBe(1);
    expect(site.stock.size).toBe(0);

    // Back online: one cycle catches up.
    site.online = true;
    const r3 = await run();
    expect(r3.online).toBe(true);
    expect(r3.pushed.failed).toBe(0);
    expect(site.stock.get(String(code.a))).toBe(1); // 5 − 4 sold
    expect(site.stock.get(siteColour)).toBe(3); // colour pushed by its website id
    expect(site.stock.get(String(code.last))).toBe(1);
    expect(site.stock.has(String(code.hidden))).toBe(false);
    const s = await status();
    expect(s).toMatchObject({ online: true, active: true, lastError: null });
    expect(s.queue.pending).toBe(0);
    expect(s.lastSuccessAt).not.toBeNull();

    // Drop in the middle of a batch: what was sent stays sent, the rest waits with no attempt counted.
    expect((await sell(v.a, 1, '250')).status).toBe(201);
    expect((await sell(v.colours, 1, '120')).status).toBe(201);
    expect((await sell(v.nude, 1, '120')).status).toBe(201);
    site.goOfflineAfter = 3; // ping + order pull + one push, then the line goes dead
    const r4 = await run();
    expect(r4.online).toBe(false);
    const waiting = await prisma.outboxEvent.findMany({ where: { status: { in: ['PENDING', 'FAILED'] } } });
    expect(waiting.length).toBe(2);
    expect(waiting.every((e) => e.attempts === 0)).toBe(true);
    site.online = true;
    await run();
    expect(site.stock.get(String(code.a))).toBe(0);
    expect(site.stock.get(siteColour)).toBe(2);
    expect((await status()).queue.pending).toBe(0);
  });

  it('website order vs shop sale on the last unit: never oversold, the order waits as a conflict', async () => {
    // The website sold the last perfume (its own stock went to 0) while the till sells the same unit offline.
    site.online = false;
    expect((await sell(v.last, 1, '600')).status).toBe(201);
    site.orders.push(order('SDW-10000001', [{ sku: String(code.last), name: 'عطر محدود', price: 600, sale_price: null, quantity: 1 }]));
    site.online = true;
    const r = await run();
    expect(r.pulled).toMatchObject({ received: 1, conflicts: 0, imported: 1 });
    const o = await prisma.shippingOrder.findUniqueOrThrow({ where: { externalOrderId: 'SDW-10000001' } });
    expect(o.status).toBe('CONFLICT');
    expect(o.source).toBe('WEBSITE');
    const bal = await prisma.inventoryBalance.findFirstOrThrow({ where: { variantId: v.last } });
    expect(bal).toMatchObject({ onHand: 0, reserved: 0 }); // nothing oversold, nothing reserved
    expect(site.stock.get(String(code.last))).toBe(0);
    const c = (await owner.get('/sync/conflicts')).body;
    expect(c.orders.map((x: { externalOrderId: string }) => x.externalOrderId)).toEqual(['SDW-10000001']);
    expect(c.orders[0].reason).toContain('عطر محدود');
    await owner.post('/notifications/scan');
    expect(await prisma.notification.count({ where: { type: 'SYNC_CONFLICT', resolvedAt: null } })).toBe(1);

    // Pulled again on the next cycles: still one ERP order.
    await run();
    await run();
    expect(await prisma.shippingOrder.count({ where: { externalOrderId: 'SDW-10000001' } })).toBe(1);

    // Decision 1: can't confirm without stock; the customer returns the till sale → confirm reserves it.
    expect((await owner.post(`/orders/${o.id}/confirm`, {})).status).toBe(409);
    const inv = await prisma.salesInvoice.findFirstOrThrow({ where: { items: { some: { variantId: v.last } } }, include: { items: true } });
    expect((await owner.post('/returns', { invoiceId: inv.id, lines: [{ salesItemId: inv.items[0]!.id, quantity: 1 }], reason: 'العميل رجّعه' }).set('X-Device-Id', deviceId).set('Idempotency-Key', randomUUID())).status).toBe(201);
    expect((await owner.post(`/orders/${o.id}/confirm`, {})).status).toBeLessThan(300);
    expect(await prisma.inventoryBalance.findFirstOrThrow({ where: { variantId: v.last } })).toMatchObject({ onHand: 1, reserved: 1 });
    await run();
    expect(site.stock.get(String(code.last))).toBe(0); // reserved for the order: still 0 for the website
    await owner.post('/notifications/scan');
    expect(await prisma.notification.count({ where: { type: 'SYNC_CONFLICT', resolvedAt: null } })).toBe(0);

    // Decision 2: another conflicting order is cancelled → the website is told.
    site.orders.push(order('SDW-10000002', [{ sku: String(code.last), name: 'عطر محدود', price: 600, sale_price: null, quantity: 1 }]));
    await run();
    const o2 = await prisma.shippingOrder.findUniqueOrThrow({ where: { externalOrderId: 'SDW-10000002' } });
    expect(o2.status).toBe('CONFLICT');
    expect((await owner.post(`/orders/${o2.id}/cancel`, { reason: 'نفدت الكمية — تم الاعتذار للعميلة' })).status).toBeLessThan(300);
    await run();
    expect(site.statuses.get('SDW-10000002')).toBe('cancelled');
  });

  it('imports website prices, coupon discount, shipping fee and prepaid card money exactly', async () => {
    const before = Number(await accountBalance(prisma, ACCOUNTS.CUSTOMER_DEPOSITS));
    site.orders.push(
      order('SDW-10000003', [{ sku: String(code.colours), name: 'روج مات – أحمر 05', price: 120, sale_price: 99, quantity: 2, variant_id: siteColour }], {
        payment_method: 'card',
        discount: 20,
        coupon_code: 'WELCOME20',
        total: 99 * 2 - 20 + 50,
      }),
    );
    await run();
    const o = await prisma.shippingOrder.findUniqueOrThrow({ where: { externalOrderId: 'SDW-10000003' }, include: { items: true } });
    expect(o).toMatchObject({ status: 'CONFIRMED', collectionStatus: 'PAID', internalNotes: null, customerNotes: 'كوبون WELCOME20' });
    expect(o.items[0]!.variantId).toBe(v.colours);
    expect(o.itemsTotal.toFixed(2)).toBe('198.00');
    expect(o.discountTotal.toFixed(2)).toBe('20.00');
    expect(o.shippingFee.toFixed(2)).toBe('50.00');
    expect(o.grandTotal.toFixed(2)).toBe('228.00');
    expect(o.prepaidAmount.toFixed(2)).toBe('228.00');
    expect(o.codAmount.toFixed(2)).toBe('0.00');
    expect(Number(await accountBalance(prisma, ACCOUNTS.CUSTOMER_DEPOSITS)) - before).toBeCloseTo(-228, 2); // liability (credit)
    const paymob = await prisma.financialAccount.findFirstOrThrow({ where: { name: { contains: 'Paymob' } } });
    expect(paymob.balance.toFixed(2)).toBe('228.00');
    expect(await prisma.inventoryBalance.findFirstOrThrow({ where: { variantId: v.colours } })).toMatchObject({ onHand: 2, reserved: 2 });
    await run();
    expect(site.stock.get(siteColour)).toBe(0); // both remaining reds are reserved for this order

    // A new website order is announced until someone starts preparing it; then the website hears "confirmed".
    await owner.post('/notifications/scan');
    expect(await prisma.notification.count({ where: { type: 'NEW_ORDER', refId: o.id, resolvedAt: null } })).toBe(1);
    expect((await owner.post(`/orders/${o.id}/status`, { status: 'PREPARING' })).status).toBeLessThan(300);
    await run();
    expect(site.statuses.get('SDW-10000003')).toBe('confirmed');
    await owner.post('/notifications/scan');
    expect(await prisma.notification.count({ where: { type: 'NEW_ORDER', refId: o.id, resolvedAt: null } })).toBe(0);

    // The pending book is balanced after all of it.
    const [tb] = await prisma.$queryRaw<{ d: string; c: string }[]>`SELECT COALESCE(SUM(debit),0)::text AS d, COALESCE(SUM(credit),0)::text AS c FROM journal_lines`;
    expect(tb!.d).toBe(tb!.c);
  });

  it('unknown items become an inbound conflict that can be re-processed or ignored', async () => {
    site.orders.push(order('SDW-10000004', [{ sku: '987654', name: 'صنف جديد على الموقع', price: 80, sale_price: null, quantity: 1 }]));
    site.orders.push(order('SDW-10000005', [{ sku: '987655', name: 'صنف تجريبي', price: 10, sale_price: null, quantity: 1 }]));
    const r = await run();
    expect(r.pulled.conflicts).toBe(2);
    let c = (await owner.get('/sync/conflicts')).body;
    expect(c.events.map((e: { externalId: string }) => e.externalId).sort()).toEqual(['SDW-10000004', 'SDW-10000005']);
    expect(c.events[0].error).toContain('غير معروفة');
    expect(await prisma.shippingOrder.count({ where: { externalOrderId: { in: ['SDW-10000004', 'SDW-10000005'] } } })).toBe(0);

    // The product is added with the website code, then the order is re-processed.
    await prisma.documentSequence.update({ where: { key: 'PRODUCT' }, data: { nextValue: 987654 } });
    const p = await owner.post('/products', { nameAr: 'صنف جديد على الموقع', purchaseCost: '40', salePrice: '80', publishOnWebsite: true, variants: [{ openingStock: [{ quantity: 3 }] }] });
    expect(p.body.code).toBe(987654);
    const ev4 = c.events.find((e: { externalId: string }) => e.externalId === 'SDW-10000004');
    const re = await owner.post(`/sync/inbound/${ev4.id}/reprocess`);
    expect(re.body.status).toBe('PROCESSED');
    expect((await prisma.shippingOrder.findUniqueOrThrow({ where: { externalOrderId: 'SDW-10000004' } })).status).toBe('CONFIRMED');
    const ev5 = c.events.find((e: { externalId: string }) => e.externalId === 'SDW-10000005');
    expect((await owner.post(`/sync/inbound/${ev5.id}/ignore`)).status).toBe(200);
    expect((await owner.post(`/sync/inbound/${ev5.id}/ignore`)).status).toBe(409);
    c = (await owner.get('/sync/conflicts')).body;
    expect(c.events).toHaveLength(0);
    // Ignored orders are not pulled in again.
    await run();
    expect(await prisma.integrationEvent.count({ where: { externalId: 'SDW-10000005' } })).toBe(1);
  });

  it('a website that keeps rejecting: exponential backoff, then stopped with an alert, then manual retry', async () => {
    await run();
    expect((await sell(v.a, 0 + 1, '250')).status).toBe(409); // a is sold out — keep the queue empty
    await owner.patch(`/products/${(await prisma.productVariant.findUniqueOrThrow({ where: { id: v.hidden } })).productId}`, { publishOnWebsite: true, version: 1 });
    // A colour with no website link can never be sent: it fails, backs off, and finally stops.
    const orphan = await prisma.productVariant.update({ where: { id: v.nude }, data: { websiteVariantId: null } });
    expect((await sell(orphan.id, 1, '120')).status).toBe(201);
    let ev = await prisma.outboxEvent.findFirstOrThrow({ where: { aggregateId: orphan.id, status: 'PENDING' } });
    await run();
    ev = await prisma.outboxEvent.findUniqueOrThrow({ where: { id: ev.id } });
    expect(ev).toMatchObject({ status: 'FAILED', attempts: 1 });
    expect(ev.lastError).toContain('غير مربوط');
    expect(ev.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 5_000);
    const calls = site.calls;
    await run(); // still backing off: not tried again
    expect((await prisma.outboxEvent.findUniqueOrThrow({ where: { id: ev.id } })).attempts).toBe(1);
    expect(site.calls).toBe(calls + 2); // ping + order pull only
    for (let n = 2; n <= MAX_ATTEMPTS; n++) {
      await prisma.outboxEvent.update({ where: { id: ev.id }, data: { nextAttemptAt: new Date() } });
      await run();
    }
    ev = await prisma.outboxEvent.findUniqueOrThrow({ where: { id: ev.id } });
    expect(ev).toMatchObject({ status: 'DEAD', attempts: MAX_ATTEMPTS });
    expect((await status()).queue.dead).toBe(1);
    await owner.post('/notifications/scan');
    expect(await prisma.notification.count({ where: { type: 'SYNC_FAILED', resolvedAt: null } })).toBe(1);

    // Fixed (linked) → retry → sent → alert closes.
    await prisma.productVariant.update({ where: { id: orphan.id }, data: { websiteVariantId: randomUUID() } });
    expect((await owner.post(`/sync/events/${ev.id}/retry`)).status).toBe(200);
    await run();
    expect((await prisma.outboxEvent.findUniqueOrThrow({ where: { id: ev.id } })).status).toBe('SENT');
    await owner.post('/notifications/scan');
    expect(await prisma.notification.count({ where: { type: 'SYNC_FAILED', resolvedAt: null } })).toBe(0);
  });

  it('prices, publishing and safety stock reach the website; only sync.manage may run sync', async () => {
    const product = await prisma.product.findFirstOrThrow({ where: { code: code.colours } });
    const pr = await owner.patch(`/products/${product.id}`, { salePrice: '135', version: product.version });
    expect(pr.status, JSON.stringify(pr.body)).toBe(200);
    // Safety stock of 1 for everything: the website may sell one unit less.
    expect((await owner.put('/settings/product.websiteReserveQty', { value: 1 })).status).toBe(200);
    await run();
    expect(site.prices.get(String(code.colours))).toBe(135);
    expect(site.stock.get(String(code.hidden))).toBe(8); // 9 − 1 reserve, now that it is published
    // Unpublished → the website stock goes to 0 and the price is no longer pushed.
    const hidden = await prisma.product.findFirstOrThrow({ where: { code: code.hidden } });
    await owner.patch(`/products/${hidden.id}`, { publishOnWebsite: false, version: hidden.version });
    await run();
    expect(site.stock.get(String(code.hidden))).toBe(0);

    // Full re-sync queues every published product once.
    const full = await owner.post('/sync/full');
    expect(full.body.queued).toBeGreaterThanOrEqual(3);
    await run();
    expect((await status()).queue.pending).toBe(0);

    const roles = (await owner.get('/roles')).body as { id: string; key: string }[];
    const branches = await owner.get('/branches');
    const u = await owner.post('/users', { username: 'shipper', displayName: 'shipper', password: 'Temp1234pass', roleIds: [roles.find((r) => r.key === 'SHIPPING_OFFICER')!.id], branchIds: [branches.body[0].id] });
    await prisma.user.update({ where: { id: u.body.id }, data: { mustChangePassword: false } });
    const c = new Client(app);
    await c.login('shipper', 'Temp1234pass');
    expect((await c.get('/sync/status')).status).toBe(403);
    expect((await c.post('/sync/run')).status).toBe(403);
    const audit = await prisma.auditLog.findMany({ where: { action: { in: ['sync.retry', 'sync.full', 'sync.ignore', 'sync.reprocess', 'order.import_website'] } } });
    expect(new Set(audit.map((a) => a.action)).size).toBe(5);
  });
});
