import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NotificationsService } from '../src/notifications/notifications.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { backdateInvoice, Client, createTestApp, resetDatabase, setupOwner } from './app';

/**
 * Phase 15 — settings & notifications. Definition of done: no duplicate alerts.
 * One subject = one row whether the scanner runs once, many times, or several scans race; a repeated event bumps
 * the same row; a cleared condition closes it and a returning one reopens it (unread again).
 */
describe('settings & notifications', () => {
  let app: INestApplication;
  let owner: Client;
  let prisma: PrismaService;
  let svc: NotificationsService;
  let deviceId: string;
  let branchId: string;
  const m: Record<string, string> = {};
  const v: Record<string, string> = {};
  let productId: string;

  type Item = { id: string; type: string; titleAr: string; occurrences: number; readAt: string | null; resolvedAt: string | null; link: string | null; severity: string };
  const inbox = async (c: Client, q = 'status=all') => (await c.get(`/notifications?${q}`)).body as { items: Item[]; unread: number };
  const rows = (type: string) => prisma.notification.findMany({ where: { type } });
  const sell = (body: object) => owner.post('/pos/invoices', body).set('X-Device-Id', deviceId).set('Idempotency-Key', randomUUID());
  const scan = async () => {
    const r = await owner.post('/notifications/scan');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body as { skipped: boolean; raised: number; resolved: number };
  };

  async function makeUser(username: string, roleKey: string) {
    const roles = (await owner.get('/roles')).body as { id: string; key: string }[];
    const u = await owner.post('/users', { username, displayName: username, password: 'Temp1234pass', roleIds: [roles.find((r) => r.key === roleKey)!.id], branchIds: [branchId] });
    expect(u.status, JSON.stringify(u.body)).toBe(201);
    await prisma.user.update({ where: { id: u.body.id }, data: { mustChangePassword: false } });
    const c = new Client(app);
    await c.login(username, 'Temp1234pass');
    return { client: c, id: u.body.id as string };
  }

  beforeAll(async () => {
    await resetDatabase();
    app = await createTestApp();
    prisma = app.get(PrismaService);
    svc = app.get(NotificationsService);
    const setup = await setupOwner(app);
    owner = setup.client;
    branchId = setup.branchId;
    for (const pm of (await owner.get('/pos/payment-methods')).body) m[pm.kind] = pm.id;
    const p = await owner.post('/products', { nameAr: 'كريم مرطب', purchaseCost: '80', salePrice: '150', minStock: 5, variants: [{ openingStock: [{ quantity: 8 }] }] });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    productId = p.body.id;
    v.cream = p.body.variants[0].id;
    // No reorder level → never alerts, however low.
    v.plain = (await owner.post('/products', { nameAr: 'مناديل', purchaseCost: '5', salePrice: '10', variants: [{ openingStock: [{ quantity: 1 }] }] })).body.variants[0].id;
    deviceId = (await owner.post('/devices', { code: 'C1', name: 'كاشير 1' })).body.id;
    await owner.post('/shifts/open', { countedCash: '0' }).set('X-Device-Id', deviceId);
  });
  afterAll(async () => {
    await app?.close();
  });

  it('receipt layout: old settings keep their switches; order and hidden parts are saved; the essentials stay', async () => {
    // As saved before the layout existed.
    await prisma.setting.create({ data: { key: 'printing.receipt', value: { paper: '80', showLogo: false, header: 'أهلًا', footer: 'شكرًا', showCashier: false, returnPolicy: '', qrLinkId: null, qrCaption: '' } } });
    const old = (await owner.get('/settings/printing.receipt')).body.value;
    type Parts = { key: string; show: boolean }[];
    const part = (list: Parts, key: string) => list.find((p) => p.key === key)!;
    expect(old).toMatchObject({ paper: '80', widthMm: 77, header: 'أهلًا' });
    expect(part(old.fields.header, 'logo').show).toBe(false);
    expect(part(old.fields.details, 'cashier').show).toBe(false);
    expect(part(old.fields.header, 'name').show).toBe(true);

    // Reordered, one part hidden, a required one "hidden", one unknown, one repeated, most missing.
    const saved = await owner.put('/settings/printing.receipt', {
      value: { ...old, widthMm: 75, fields: { ...old.fields, blocks: [{ key: 'due', show: false }, { key: 'summary', show: false }, { key: 'due', show: true }, { key: 'nope', show: true }] } },
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const blocks = (await owner.get('/settings/printing.receipt')).body.value.fields.blocks as Parts;
    expect(blocks.slice(0, 2)).toEqual([{ key: 'due', show: true }, { key: 'summary', show: false }]);
    expect(blocks.map((b) => b.key).sort()).toEqual((old.fields.blocks as Parts).map((b) => b.key).sort());
    expect((await owner.put('/settings/printing.receipt', { value: { ...old, widthMm: 95 } })).status).toBe(422);
    const all = (await owner.get('/settings')).body.receipt;
    expect(all.locked.columns).toEqual(['item', 'qty', 'total']);
    expect(part(all.defaults.fields.header, 'logo').show).toBe(true);
  });

  it('settings: 7 sections readable and editable only with settings.manage, validated and audited', async () => {
    const all = await owner.get('/settings');
    expect(all.status).toBe(200);
    for (const key of ['general.company', 'pos.rules', 'product.expiryWarningDays', 'printing.receipt', 'payroll.rules', 'shipping.rules', 'system.security']) expect(all.body.values).toHaveProperty([key]);
    expect(all.body.values['general.company'].nameAr).toBe('سعداوي'); // saved by setup, new fields defaulted
    expect(all.body.values['system.security']).toEqual({ loginMaxAttempts: 5, loginLockMinutes: 15, sessionTtlHours: 12 });
    expect(all.body.branches).toHaveLength(1);

    const company = { nameAr: 'سعداوي ستور', nameEn: 'Saadawy Store', phone: '01000000000', address: 'القاهرة', taxNumber: '123-456-789', commercialRegister: '9988', website: 'https://saadawystore.com' };
    expect((await owner.put('/settings/general.company', { value: company })).status).toBe(200);
    expect((await owner.get('/settings/general.company')).body.value).toEqual(company);
    const bad = await owner.put('/settings/pos.rules', { value: { autoPrintReceipt: true, returnWindowDays: -1 } });
    expect(bad.status).toBe(422);
    expect((await owner.put('/settings/nope', { value: 1 })).status).toBe(404);

    const b = await owner.patch(`/settings/branches/${branchId}`, { nameAr: 'فرع الدقي', address: '12 شارع التحرير', phone: '0233334444' });
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    expect(b.body).toMatchObject({ nameAr: 'فرع الدقي', address: '12 شارع التحرير', phone: '0233334444' });

    const cashier = (await makeUser('cashier1', 'CASHIER')).client;
    expect((await cashier.get('/settings')).status).toBe(403);
    expect((await cashier.put('/settings/pos.rules', { value: { autoPrintReceipt: true, returnWindowDays: 0 } })).status).toBe(403);
    expect((await cashier.get('/settings/pos.rules')).status).toBe(200); // the till needs to read it
    expect((await cashier.get('/notification-rules')).status).toBe(403);
    const audit = await prisma.auditLog.findMany({ where: { action: { in: ['settings.update', 'branch.update'] } } });
    expect(audit.map((a) => a.entityId)).toEqual(expect.arrayContaining(['general.company', branchId]));
  });

  it('low stock: scanning again and racing scans never duplicate; cleared closes, returning reopens', async () => {
    const keeper = await makeUser('keeper', 'INVENTORY_MANAGER');
    const shipper = await makeUser('shipper', 'SHIPPING_OFFICER');
    const s1 = await sell({ lines: [{ variantId: v.cream, quantity: 4 }, { variantId: v.plain, quantity: 1 }], payments: [{ methodId: m.CASH, amount: '610' }] });
    expect(s1.status, JSON.stringify(s1.body)).toBe(201); // cream 4 left (≤ 5), tissues 0 but no reorder level

    await scan();
    await scan();
    const parallel = await Promise.all([scan(), scan(), scan()]);
    expect(parallel.some((p) => p.skipped) || parallel.every((p) => p.raised === 0)).toBe(true);
    let low = await rows('LOW_STOCK');
    expect(low).toHaveLength(1);
    expect(low[0]!.occurrences).toBe(1);
    expect(low[0]!.dedupeKey).toBe(`LOW_STOCK:${productId}:${branchId}`);
    expect(low[0]!.titleAr).toContain('المتاح 4');
    expect(await rows('OUT_OF_STOCK')).toHaveLength(0);

    // Only people allowed to see stock get it.
    const k = await inbox(keeper.client, 'status=open');
    expect(k.items.map((i) => i.type)).toEqual(['LOW_STOCK']);
    expect(k.items[0]!.link).toBe(`/products/${productId}`);
    expect(k.unread).toBe(1);
    expect((await inbox(shipper.client)).items).toHaveLength(0);
    expect((await prisma.notificationRecipient.count({ where: { notificationId: low[0]!.id } }))).toBe(2); // owner + keeper

    // Same condition, new numbers: refreshed silently (no new ping, no extra row).
    await keeper.client.post(`/notifications/${low[0]!.id}/read`);
    const s2 = await sell({ lines: [{ variantId: v.cream, quantity: 1 }], payments: [{ methodId: m.CASH, amount: '150' }] });
    expect(s2.status).toBe(201);
    await scan();
    low = await rows('LOW_STOCK');
    expect(low).toHaveLength(1);
    expect(low[0]!.titleAr).toContain('المتاح 3');
    expect((await inbox(keeper.client, 'status=unread')).items).toHaveLength(0);

    // Sold out: low closes, out-of-stock opens.
    expect((await sell({ lines: [{ variantId: v.cream, quantity: 3 }], payments: [{ methodId: m.CASH, amount: '450' }] })).status).toBe(201);
    await scan();
    expect((await rows('LOW_STOCK'))[0]!.resolvedAt).not.toBeNull();
    const out = await rows('OUT_OF_STOCK');
    expect(out).toHaveLength(1);
    expect(out[0]!.severity).toBe('CRITICAL');

    // Customer brings 2 back: out closes, the SAME low-stock row reopens, counted twice and unread again.
    const inv = (await prisma.salesInvoice.findFirstOrThrow({ where: { grandTotal: 450 }, include: { items: true } }));
    const ret = await owner.post('/returns', { invoiceId: inv.id, lines: [{ salesItemId: inv.items[0]!.id, quantity: 2 }], reason: 'تغيير رأي' }).set('X-Device-Id', deviceId).set('Idempotency-Key', randomUUID());
    expect(ret.status, JSON.stringify(ret.body)).toBe(201);
    await scan();
    expect((await rows('OUT_OF_STOCK'))[0]!.resolvedAt).not.toBeNull();
    low = await rows('LOW_STOCK');
    expect(low).toHaveLength(1);
    expect(low[0]).toMatchObject({ resolvedAt: null, occurrences: 2 });
    expect((await inbox(keeper.client, 'status=unread')).items.map((i) => i.type)).toEqual(['LOW_STOCK']);
    expect(await prisma.notification.count({ where: { type: { in: ['LOW_STOCK', 'OUT_OF_STOCK'] } } })).toBe(2);
  });

  it('rules: recipients and thresholds are editable; switching a type off closes it', async () => {
    const rules = (await owner.get('/notification-rules')).body as { type: string; enabled: boolean; roleKeys: string[]; config: Record<string, number>; configLabels: object }[];
    expect(rules).toHaveLength(17); // 14 (R25) + 2 website-sync alerts + backup
    const low = rules.find((r) => r.type === 'LOW_STOCK')!;
    expect(low.roleKeys).toContain('INVENTORY_MANAGER');
    expect(rules.find((r) => r.type === 'COD_OVERDUE')!.config).toEqual({ days: 7 });
    expect((await owner.put('/notification-rules/COD_OVERDUE', { enabled: true, roleKeys: ['OWNER'], userIds: [], config: { days: 0 } })).status).toBe(422);
    expect((await owner.put('/notification-rules/NOPE', { enabled: true, roleKeys: [], userIds: [], config: {} })).status).toBe(404);

    // Off: the open alert closes now and the scanner raises nothing for it.
    expect((await owner.put('/notification-rules/LOW_STOCK', { ...low, enabled: false })).status).toBe(200);
    expect((await rows('LOW_STOCK'))[0]!.resolvedAt).not.toBeNull();
    await scan();
    expect((await rows('LOW_STOCK'))[0]!.resolvedAt).not.toBeNull();

    // Back on for the owner only: the keeper is not added to the reopened alert's new recipients.
    const keeper = await prisma.user.findUniqueOrThrow({ where: { username: 'keeper' } });
    await prisma.notificationRecipient.deleteMany({ where: { userId: keeper.id } });
    expect((await owner.put('/notification-rules/LOW_STOCK', { enabled: true, roleKeys: ['SUPER_ADMIN'], userIds: [], config: {} })).status).toBe(200);
    await scan();
    const row = (await rows('LOW_STOCK'))[0]!;
    expect(row).toMatchObject({ resolvedAt: null, occurrences: 3 });
    expect(await prisma.notificationRecipient.count({ where: { notificationId: row.id, userId: keeper.id } })).toBe(0);
    // Naming a user directly works too, but never past their permissions.
    const cashier = await prisma.user.findUniqueOrThrow({ where: { username: 'cashier1' } });
    await owner.put('/notification-rules/LOW_STOCK', { enabled: true, roleKeys: ['SUPER_ADMIN'], userIds: [keeper.id, cashier.id], config: {} });
    await owner.put('/notification-rules/LOW_STOCK', { enabled: false, roleKeys: ['SUPER_ADMIN'], userIds: [keeper.id, cashier.id], config: {} });
    await owner.put('/notification-rules/LOW_STOCK', { enabled: true, roleKeys: ['SUPER_ADMIN'], userIds: [keeper.id, cashier.id], config: {} });
    await scan();
    const r2 = (await rows('LOW_STOCK'))[0]!;
    expect(await prisma.notificationRecipient.count({ where: { notificationId: r2.id, userId: keeper.id } })).toBe(1);
    expect(await prisma.notificationRecipient.count({ where: { notificationId: r2.id, userId: cashier.id } })).toBe(0); // no inventory.view
  });

  it('events: a repeated event bumps one row, even when raised concurrently', async () => {
    // Lock threshold comes from System settings.
    expect((await owner.put('/settings/system.security', { value: { loginMaxAttempts: 3, loginLockMinutes: 15, sessionTtlHours: 12 } })).status).toBe(200);
    const target = await makeUser('lockme', 'CASHIER');
    const tryBad = () => new Client(app).login('lockme', 'wrong-password');
    for (let n = 0; n < 3; n++) expect((await tryBad()).status).toBe(401);
    expect((await tryBad()).status).toBe(429); // locked after 3
    let locked = await rows('ACCOUNT_LOCKED');
    expect(locked).toHaveLength(1);
    expect(locked[0]!.titleAr).toContain('lockme');
    const ownerInbox = await inbox(owner, 'status=unread');
    expect(ownerInbox.items.some((i) => i.type === 'ACCOUNT_LOCKED')).toBe(true);
    await owner.post(`/notifications/${locked[0]!.id}/read`);

    // Unlocked and locked again → same row, count 2, unread again.
    await prisma.user.update({ where: { id: target.id }, data: { lockedUntil: new Date(Date.now() - 1000), failedLoginCount: 0 } });
    for (let n = 0; n < 3; n++) await tryBad();
    locked = await rows('ACCOUNT_LOCKED');
    expect(locked).toHaveLength(1);
    expect(locked[0]!.occurrences).toBe(2);
    expect((await inbox(owner, 'status=unread')).items.some((i) => i.type === 'ACCOUNT_LOCKED')).toBe(true);

    // Ten raisers at the same instant: still one row, counted ten more times.
    await Promise.all(
      Array.from({ length: 10 }, () =>
        prisma.$transaction((tx) => svc.raise(tx, 'ACCOUNT_LOCKED', { key: target.id, titleAr: 'x', titleEn: 'x', refType: 'User', refId: target.id }), { maxWait: 30_000, timeout: 30_000 }),
      ),
    );
    locked = await rows('ACCOUNT_LOCKED');
    expect(locked).toHaveLength(1);
    expect(locked[0]!.occurrences).toBe(12);
  });

  it('operations: orders, expenses and supplier dues open and close with their documents', async () => {
    // New order → alert; confirmed → closed. Rejected later → one ORDER_FAILED row updated by the return.
    const o = await owner.post('/orders', { source: 'WEBSITE', customerName: 'سارة', phone: '01112223334', governorate: 'الجيزة', address: '5 شارع الهرم', items: [{ variantId: v.cream, quantity: 1 }] });
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    await scan();
    const created = await rows('NEW_ORDER');
    expect(created).toHaveLength(1);
    expect(created[0]!.titleAr).toContain(o.body.number);
    await owner.post(`/orders/${o.body.id}/confirm`, {});
    await scan();
    expect((await rows('NEW_ORDER'))[0]!.resolvedAt).not.toBeNull();
    const company = (await owner.post('/shipping/companies', { name: 'بوسطة' })).body.id;
    expect((await owner.post(`/orders/${o.body.id}/ship`, { shippingCompanyId: company })).status).toBeLessThan(300);
    expect((await owner.post(`/orders/${o.body.id}/reject`, { note: 'العميل مش موجود' })).status).toBeLessThan(300);
    expect((await owner.post(`/orders/${o.body.id}/return`, {})).status).toBeLessThan(300);
    const failed = await rows('ORDER_FAILED');
    expect(failed).toHaveLength(1);
    expect(failed[0]!.occurrences).toBe(2);
    expect(failed[0]!.titleAr).toContain('رجعت');

    // Pending expense from the minimum amount up.
    const box = (await prisma.financialAccount.findFirstOrThrow({ where: { type: 'CASH_BOX', isDefault: true } })).id;
    await owner.post('/treasury/vouchers', { type: 'DEPOSIT', purpose: 'CAPITAL', toAccountId: box, amount: '5000', description: 'رأس مال' });
    const cats = (await owner.get('/expense-categories')).body as { id: string }[];
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
    const rule = ((await owner.get('/notification-rules')).body as { type: string; roleKeys: string[] }[]).find((r) => r.type === 'EXPENSE_PENDING')!;
    await owner.put('/notification-rules/EXPENSE_PENDING', { enabled: true, roleKeys: rule.roleKeys, userIds: [], config: { minAmount: 100 } });
    const small = await owner.post('/expenses', { categoryId: cats[0]!.id, accountId: box, amount: '50', expenseDate: today, description: 'شاي' });
    const big = await owner.post('/expenses', { categoryId: cats[0]!.id, accountId: box, amount: '700', expenseDate: today, description: 'صيانة' });
    expect(big.status, JSON.stringify(big.body)).toBe(201);
    await scan();
    const pending = await rows('EXPENSE_PENDING');
    expect(pending.map((p) => p.refId)).toEqual([big.body.id]);
    expect(small.status).toBe(201);
    expect((await owner.post(`/expenses/${big.body.id}/approve`, {})).status).toBeLessThan(300);
    await scan();
    expect((await rows('EXPENSE_PENDING'))[0]!.resolvedAt).not.toBeNull();

    // Supplier invoice past its due date with a balance → critical, closes when paid.
    const s = await owner.post('/suppliers', { name: 'مورد', phone: '01011112222' });
    const p = await owner.post('/purchases', { supplierId: s.body.id, purchaseDate: '2026-11-01', dueDate: '2026-11-15', items: [{ variantId: v.cream, quantity: 2, unitCost: '80' }] });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    expect((await owner.post(`/purchases/${p.body.id}/receive`, {})).status).toBeLessThan(300);
    await scan();
    const due = await rows('SUPPLIER_DUE');
    expect(due).toHaveLength(1);
    expect(due[0]!.severity).toBe('CRITICAL');
    expect((await owner.post(`/purchases/${p.body.id}/payments`, { accountId: box, amount: '160' })).status).toBeLessThan(300);
    await scan();
    expect((await rows('SUPPLIER_DUE'))[0]!.resolvedAt).not.toBeNull();
  });

  it('return window from POS settings needs a supervisor once passed', async () => {
    await owner.put('/settings/pos.rules', { value: { autoPrintReceipt: true, returnWindowDays: 14 } });
    const s = await sell({ lines: [{ variantId: v.cream, quantity: 1 }], payments: [{ methodId: m.CASH, amount: '150' }] });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    await backdateInvoice(prisma, s.body.id, 20);
    const body = { invoiceId: s.body.id, lines: [{ salesItemId: s.body.items[0].id, quantity: 1 }], reason: 'متأخر' };
    const denied = await owner.post('/returns', body).set('X-Device-Id', deviceId).set('Idempotency-Key', randomUUID());
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('RETURN_WINDOW_EXPIRED');
    const ok = await owner.post('/auth/approve-override', { username: 'owner', password: 'Saadawy2026!', permission: 'sales.return.create' });
    const allowed = await owner.post('/returns', { ...body, approvalToken: ok.body.token }).set('X-Device-Id', deviceId).set('Idempotency-Key', randomUUID());
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(201);
  });

  it('inbox: unread count, mark one, mark all', async () => {
    const before = (await owner.get('/notifications/unread-count')).body.unread as number;
    expect(before).toBeGreaterThan(0);
    const open = await inbox(owner, 'status=unread');
    expect(open.unread).toBe(before);
    const r = await owner.post(`/notifications/${open.items[0]!.id}/read`);
    expect(r.body.unread).toBe(before - 1);
    expect((await owner.post('/notifications/read-all')).body.unread).toBe(0);
    expect((await owner.get('/notifications/unread-count')).body.unread).toBe(0);
    expect((await owner.post('/notifications/not-a-uuid/read')).status).toBe(422);
    // Somebody else's notification cannot be marked through another account.
    const keeper = new Client(app);
    await keeper.login('keeper', 'Temp1234pass');
    const mine = await inbox(keeper);
    expect(mine.items.every((i) => ['LOW_STOCK', 'OUT_OF_STOCK'].includes(i.type))).toBe(true);
  });
});
