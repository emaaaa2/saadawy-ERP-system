import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, accountBalance } from '../src/finance/ledger';
import { PrismaService } from '../src/prisma/prisma.service';
import { Client, createTestApp, resetDatabase, setupOwner } from './app';

/**
 * Phase 12 — customers, shipping orders and carriers (R17, R18, D13):
 * reservation without double deduction, stock to "goods with carrier" on shipping, revenue on delivery,
 * COD owed by the carrier (never in a cash box before settlement), deposits, partial delivery, returns, settlements.
 * Books must reconcile after every scenario.
 */
describe('customers & shipping', () => {
  let app: INestApplication;
  let owner: Client;
  let prisma: PrismaService;
  const v: Record<string, string> = {};
  const m: Record<string, string> = {};
  const o: Record<string, { id: string; number: string }> = {};
  let bosta: string;
  let mainBox: string;

  const bal = (variantId: string) => prisma.inventoryBalance.findFirstOrThrow({ where: { variantId, location: { condition: 'SELLABLE' } } });
  const order = (id: string) => prisma.shippingOrder.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { lineNo: 'asc' } } } });
  const cashTotal = async () => (await prisma.financialAccount.findMany()).reduce((s, a) => s + Number(a.balance), 0);
  const ledger = async (code: string) => Number(await accountBalance(prisma, code));

  async function expectBooksReconcile() {
    const [s] = await prisma.$queryRaw<{ v: string | null }[]>`
      SELECT SUM(b."onHand" * v."avgCost")::text AS v FROM inventory_balances b
      JOIN storage_locations l ON l.id = b."locationId" AND l.condition = 'SELLABLE'
      JOIN product_variants v ON v.id = b."variantId"`;
    expect(await ledger(ACCOUNTS.INVENTORY), 'inventory').toBeCloseTo(Number(s?.v ?? 0), 2);
    for (const b of await prisma.financialAccount.findMany({ include: { ledgerAccount: true } })) {
      expect(await ledger(b.ledgerAccount.code), b.name).toBeCloseTo(Number(b.balance), 2);
    }
    // Goods with carriers = what is out of the shop and neither delivered nor back.
    const [w] = await prisma.$queryRaw<{ v: string | null }[]>`
      SELECT SUM(("quantity" - "deliveredQty" - "returnedQty") * COALESCE("unitCost", 0))::text AS v FROM shipping_order_items`;
    expect(await ledger(ACCOUNTS.GOODS_WITH_CARRIERS), 'goods with carriers').toBeCloseTo(Number(w?.v ?? 0), 2);
    const pending = await prisma.shippingOrder.aggregate({ where: { collectionStatus: 'PENDING_WITH_CARRIER' }, _sum: { codDue: true } });
    expect(await ledger(ACCOUNTS.CARRIER_RECEIVABLES), 'carrier receivables').toBeCloseTo(Number(pending._sum.codDue ?? 0), 2);
    const [dep] = await prisma.$queryRaw<{ v: string | null }[]>`SELECT SUM("prepaidAmount" - "depositApplied")::text AS v FROM shipping_orders`;
    // 2400 is a liability: its balance is credit-positive.
    expect(-(await ledger(ACCOUNTS.CUSTOMER_DEPOSITS)), 'customer deposits').toBeCloseTo(Number(dep?.v ?? 0), 2);
    const reserved = await prisma.stockReservation.aggregate({ where: { status: 'ACTIVE' }, _sum: { quantity: true } });
    const [r] = await prisma.$queryRaw<{ v: bigint | null }[]>`SELECT SUM("reserved")::bigint AS v FROM inventory_balances`;
    expect(Number(r?.v ?? 0), 'reserved').toBe(reserved._sum.quantity ?? 0);
    const [tb] = await prisma.$queryRaw<{ d: string; c: string }[]>`SELECT SUM(debit)::text d, SUM(credit)::text c FROM journal_lines`;
    expect(tb!.d).toBe(tb!.c);
  }

  const newOrder = (items: { variantId: string; quantity: number; discount?: object }[], extra: object = {}) =>
    owner.post('/orders', { source: 'PHONE', customerName: 'سارة', phone: '01112223334', governorate: 'القاهرة', address: '12 شارع التحرير، الدقي', shippingFee: '60', items, ...extra });

  beforeAll(async () => {
    await resetDatabase();
    app = await createTestApp();
    prisma = app.get(PrismaService);
    owner = (await setupOwner(app)).client;
    for (const pm of (await owner.get('/pos/payment-methods')).body) m[pm.kind] = pm.id;
    const a = await owner.post('/products', { nameAr: 'روج', purchaseCost: '50', salePrice: '100', maxDiscountPercent: '10', variants: [{ openingStock: [{ quantity: 5 }] }] });
    const b = await owner.post('/products', { nameAr: 'كريم', purchaseCost: '33.33', salePrice: '150', variants: [{ openingStock: [{ quantity: 20 }] }] });
    v.a = a.body.variants[0].id;
    v.b = b.body.variants[0].id;
    mainBox = (await prisma.financialAccount.findFirstOrThrow({ where: { type: 'CASH_BOX', isDefault: true } })).id;
  });
  afterAll(async () => {
    await app?.close();
  });

  describe('customers', () => {
    it('one customer per phone in any format; codes are sequential; addresses keep one default', async () => {
      const c = await owner.post('/customers', { name: 'منى', phone: '01012345678', email: 'mona@example.com' });
      expect(c.status, JSON.stringify(c.body)).toBe(201);
      expect(c.body.code).toBe(1);
      expect(c.body.phone).toBe('201012345678');
      const dup = await owner.post('/customers', { name: 'منى 2', phone: '+20 10 1234 5678' });
      expect(dup.status).toBe(409);
      expect(dup.body.error.code).toBe('PHONE_TAKEN');
      expect((await owner.post('/customers', { name: 'غلط', phone: '12345' })).status).toBe(422);
      const a1 = await owner.post(`/customers/${c.body.id}/addresses`, { governorate: 'الجيزة', address: 'شارع الهرم، عمارة 4' });
      expect(a1.body.isDefault).toBe(true);
      const a2 = await owner.post(`/customers/${c.body.id}/addresses`, { governorate: 'القاهرة', address: 'مدينة نصر، عباس العقاد', isDefault: true });
      expect(a2.body.isDefault).toBe(true);
      const detail = await owner.get(`/customers/${c.body.id}`);
      expect(detail.body.addresses.filter((x: { isDefault: boolean }) => x.isDefault)).toHaveLength(1);
      expect(detail.body.addresses[0].id).toBe(a2.body.id);
      const other = await owner.post('/customers', { name: 'هدى', phone: '01099998888' });
      expect((await owner.patch(`/customers/${other.body.id}`, { phone: '01012345678' })).body.error.code).toBe('PHONE_TAKEN');
      const found = await owner.get('/customers?q=0101234');
      expect(found.body.items.map((x: { id: string }) => x.id)).toContain(c.body.id);
      expect((await owner.get('/customers?q=2')).body.items[0].code).toBe(2);
    });
  });

  describe('carriers & zones', () => {
    it('creates a carrier and a governorate fee', async () => {
      const c = await owner.post('/shipping/companies', { name: 'بوسطة', phone: '19043' });
      expect(c.status, JSON.stringify(c.body)).toBe(201);
      bosta = c.body.id;
      expect((await owner.post('/shipping/companies', { name: 'بوسطة' })).body.error.code).toBe('NAME_TAKEN');
      expect((await owner.put('/shipping/zones', { governorate: 'القاهرة', customerFee: '60', carrierCost: '45' })).status).toBe(200);
      await owner.put('/shipping/zones', { governorate: 'القاهرة', customerFee: '65', carrierCost: '45' });
      const zones = (await owner.get('/shipping/zones')).body;
      expect(zones).toHaveLength(1);
      expect(zones[0].customerFee).toBe('65.00');
    });
  });

  describe('order cycle', () => {
    it('creates an order with server prices; links / creates the customer by phone; touches no stock and no money', async () => {
      const r = await newOrder([{ variantId: v.a, quantity: 3, unitPrice: '1' } as never], { externalOrderId: 'WEB-1001' });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.number).toBe('ORD-01-000001');
      o.a = r.body;
      const ord = await order(o.a.id);
      expect(ord.items[0]!.unitPrice.toFixed(2)).toBe('100.00');
      expect(ord.grandTotal.toFixed(2)).toBe('360.00');
      expect(ord.status).toBe('NEW');
      const customer = await prisma.customer.findUniqueOrThrow({ where: { phone: '201112223334' }, include: { addresses: true } });
      expect(ord.customerId).toBe(customer.id);
      expect(customer.addresses).toHaveLength(1);
      expect((await bal(v.a)).onHand).toBe(5);
      expect((await newOrder([{ variantId: v.a, quantity: 1 }], { externalOrderId: 'WEB-1001' })).body.error.code).toBe('ORDER_EXISTS');
      await expectBooksReconcile();
    });

    it('confirming reserves stock: nothing leaves the shelf, but no one else can take those units', async () => {
      expect((await owner.post(`/orders/${o.a.id}/ship`, { shippingCompanyId: bosta })).body.error.code).toBe('ORDER_STATE');
      const c = await owner.post(`/orders/${o.a.id}/confirm`, {});
      expect(c.status, JSON.stringify(c.body)).toBe(200);
      const b = await bal(v.a);
      expect([b.onHand, b.reserved]).toEqual([5, 3]);
      const second = await newOrder([{ variantId: v.a, quantity: 3 }]);
      o.tooMany = second.body;
      const fail = await owner.post(`/orders/${second.body.id}/confirm`, {});
      expect(fail.status).toBe(409);
      expect(fail.body.error.code).toBe('INSUFFICIENT_STOCK');
      expect(fail.body.error.details.available).toBe(2);
      // Stock adjustments and the till see only the available quantity either.
      const loss = await owner.post('/inventory/adjustments', { type: 'LOSS', reason: 'فقد قطع', lines: [{ variantId: v.a, quantity: 3 }] });
      expect(loss.status).toBe(409);
      await expectBooksReconcile();
    });

    it('two orders racing for the last units: exactly one reservation wins', async () => {
      const x = await newOrder([{ variantId: v.a, quantity: 2 }]);
      const y = await newOrder([{ variantId: v.a, quantity: 2 }]);
      const results = await Promise.all([owner.post(`/orders/${x.body.id}/confirm`, {}), owner.post(`/orders/${y.body.id}/confirm`, {})]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect((await bal(v.a)).reserved).toBe(5);
      const winner = results[0]!.status === 200 ? x.body : y.body;
      expect((await owner.post(`/orders/${winner.id}/cancel`, { reason: 'العميل لغى' })).status).toBe(200);
      expect((await bal(v.a)).reserved).toBe(3);
      expect((await order(winner.id)).status).toBe('CANCELLED');
      expect((await owner.post(`/orders/${winner.id}/confirm`, {})).body.error.code).toBe('ORDER_STATE');
      await expectBooksReconcile();
    });

    it('shipping deducts the stock exactly once and moves its cost to "goods with carrier"; no money moves', async () => {
      const before = await cashTotal();
      await owner.post(`/orders/${o.a.id}/status`, { status: 'PREPARING' });
      expect((await owner.post(`/orders/${o.a.id}/status`, { status: 'OUT_FOR_DELIVERY' })).body.error.code).toBe('ORDER_STATE');
      const s = await owner.post(`/orders/${o.a.id}/ship`, { shippingCompanyId: bosta, trackingNumber: 'BST-77' });
      expect(s.status, JSON.stringify(s.body)).toBe(200);
      const b = await bal(v.a);
      expect([b.onHand, b.reserved]).toEqual([2, 0]);
      const moves = await prisma.inventoryMovement.findMany({ where: { refId: o.a.id } });
      expect(moves.map((x) => [x.type, x.quantity])).toEqual([['SHIPMENT_OUT', -3]]);
      expect(await ledger(ACCOUNTS.GOODS_WITH_CARRIERS)).toBe(150);
      const ord = await order(o.a.id);
      expect(ord.shippingCost?.toFixed(2)).toBe('45.00'); // from the governorate rate
      expect(await cashTotal()).toBe(before);
      expect((await owner.post(`/orders/${o.a.id}/cancel`, { reason: 'إلغاء بعد الشحن' })).body.error.code).toBe('ORDER_STATE');
      await expectBooksReconcile();
    });

    it('delivery (COD) recognises the sale; the money is owed by the carrier and is NOT in any cash box', async () => {
      const before = await cashTotal();
      await owner.post(`/orders/${o.a.id}/status`, { status: 'OUT_FOR_DELIVERY' });
      const d = await owner.post(`/orders/${o.a.id}/deliver`, {});
      expect(d.status, JSON.stringify(d.body)).toBe(200);
      expect(d.body.invoiceNumber).toBe('INV-01-000001');
      const inv = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: d.body.invoiceId }, include: { items: true } });
      expect([inv.channel, inv.grandTotal.toFixed(2), inv.shippingFee.toFixed(2), inv.costTotal.toFixed(2)]).toEqual(['SHIPPING', '360.00', '60.00', '150.00']);
      const ord = await order(o.a.id);
      expect([ord.status, ord.collectionStatus, ord.codDue.toFixed(2)]).toEqual(['DELIVERED', 'PENDING_WITH_CARRIER', '360.00']);
      expect(await cashTotal()).toBe(before);
      expect(await ledger(ACCOUNTS.CARRIER_RECEIVABLES)).toBe(360);
      expect(await ledger(ACCOUNTS.SHIPPING_REVENUE)).toBe(-60);
      expect(await ledger(ACCOUNTS.GOODS_WITH_CARRIERS)).toBe(0);
      expect((await owner.post(`/orders/${o.a.id}/deliver`, {})).body.error.code).toBe('ORDER_STATE');
      await expectBooksReconcile();
    });

    it('a deposit waits in "customer deposits" and is applied on delivery; refunds never exceed what is held', async () => {
      const r = await newOrder([{ variantId: v.b, quantity: 2 }], { customerName: 'نهى', phone: '01223334445', shippingFee: '50' });
      o.deposit = r.body;
      const instapay = await prisma.financialAccount.findFirstOrThrow({ where: { type: 'INSTAPAY' } });
      const p = await owner.post(`/orders/${o.deposit.id}/payments`, { methodId: m.INSTAPAY, amount: '100', reference: 'IP-55' });
      expect(p.status, JSON.stringify(p.body)).toBe(201);
      expect((await prisma.financialAccount.findUniqueOrThrow({ where: { id: instapay.id } })).balance.toFixed(2)).toBe('100.00');
      expect(-(await ledger(ACCOUNTS.CUSTOMER_DEPOSITS))).toBe(100);
      expect((await order(o.deposit.id)).collectionStatus).toBe('PARTIALLY_PAID');
      expect((await owner.post(`/orders/${o.deposit.id}/payments`, { methodId: m.CASH, amount: '300' })).body.error.code).toBe('OVERPAID');
      expect((await owner.post(`/orders/${o.deposit.id}/refunds`, { methodId: m.INSTAPAY, amount: '150' })).body.error.code).toBe('OVER_REFUND');
      await owner.post(`/orders/${o.deposit.id}/confirm`, {});
      await owner.post(`/orders/${o.deposit.id}/ship`, { shippingCompanyId: bosta });
      const d = await owner.post(`/orders/${o.deposit.id}/deliver`, {});
      expect(d.status, JSON.stringify(d.body)).toBe(200);
      const ord = await order(o.deposit.id);
      expect([ord.codDue.toFixed(2), ord.depositApplied.toFixed(2)]).toEqual(['250.00', '100.00']);
      expect(await ledger(ACCOUNTS.CUSTOMER_DEPOSITS)).toBe(0);
      expect((await owner.post(`/orders/${o.deposit.id}/refunds`, { methodId: m.INSTAPAY, amount: '1' })).body.error.code).toBe('OVER_REFUND');
      await expectBooksReconcile();
    });

    it('partial delivery: only what the customer kept is sold; the rest returns to stock at the cost it left with', async () => {
      const r = await newOrder([{ variantId: v.b, quantity: 3 }, { variantId: v.a, quantity: 2, discount: { type: 'PERCENT', value: '10' } }], { customerName: 'ريم', phone: '01556667778', orderDiscount: { type: 'AMOUNT', value: '30' } });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      o.partial = r.body;
      const before = await order(o.partial.id);
      expect(before.grandTotal.toFixed(2)).toBe('660.00'); // 450 + 180 − 30 + 60
      await owner.post(`/orders/${o.partial.id}/confirm`, {});
      await owner.post(`/orders/${o.partial.id}/ship`, { shippingCompanyId: bosta, shippingCost: '40' });
      const stockB = (await bal(v.b)).onHand;
      const [lineB, lineA] = before.items;
      const d = await owner.post(`/orders/${o.partial.id}/deliver`, { items: [{ itemId: lineB!.id, quantity: 1 }, { itemId: lineA!.id, quantity: 2 }] });
      expect(d.status, JSON.stringify(d.body)).toBe(200);
      const inv = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: d.body.invoiceId }, include: { items: true } });
      expect(inv.items.map((i) => i.quantity).sort()).toEqual([1, 2]);
      // Delivered value = line B 1/3 + line A in full (+ the fee), every discount share kept to the cent.
      const net = inv.items.reduce((s, i) => s + Number(i.netTotal), 0);
      expect(Number(inv.grandTotal)).toBeCloseTo(net + 60, 2);
      expect(Number(inv.subtotal) - Number(inv.lineDiscountTotal) - Number(inv.invoiceDiscountTotal)).toBeCloseTo(net, 2);
      expect((await order(o.partial.id)).codDue.toFixed(2)).toBe(inv.grandTotal.toFixed(2));
      expect(await ledger(ACCOUNTS.GOODS_WITH_CARRIERS)).toBeCloseTo(66.66, 2); // 2 creams still with the carrier
      await expectBooksReconcile();
      const back = await owner.post(`/orders/${o.partial.id}/return`, { note: 'رجعوا مع المندوب' });
      expect(back.status, JSON.stringify(back.body)).toBe(200);
      expect(back.body.status).toBe('RETURNED_PARTIAL');
      expect((await bal(v.b)).onHand).toBe(stockB + 2);
      expect(await ledger(ACCOUNTS.GOODS_WITH_CARRIERS)).toBe(0);
      expect((await owner.post(`/orders/${o.partial.id}/return`, {})).body.error.code).toBe('ORDER_STATE');
      await expectBooksReconcile();
    });

    it('refused parcel: no sale, stock comes back, the deposit is refunded and the order can no longer be cancelled', async () => {
      const r = await newOrder([{ variantId: v.b, quantity: 1 }], { customerName: 'دينا', phone: '01009090909' });
      o.refused = r.body;
      await owner.post(`/orders/${o.refused.id}/payments`, { methodId: m.CASH, amount: '50' });
      expect((await prisma.payment.findFirstOrThrow({ where: { orderId: o.refused.id } })).financialAccountId).toBe(mainBox);
      await owner.post(`/orders/${o.refused.id}/confirm`, {});
      await owner.post(`/orders/${o.refused.id}/ship`, { shippingCompanyId: bosta });
      const stock = (await bal(v.b)).onHand;
      expect((await owner.post(`/orders/${o.refused.id}/reject`, { note: 'العميل رفض' })).status).toBe(200);
      const back = await owner.post(`/orders/${o.refused.id}/return`, {});
      expect(back.body.status).toBe('RETURNED_FULL');
      expect((await bal(v.b)).onHand).toBe(stock + 1);
      expect(await prisma.salesInvoice.count({ where: { shippingOrderId: o.refused.id } })).toBe(0);
      const rf = await owner.post(`/orders/${o.refused.id}/refunds`, { methodId: m.CASH, amount: '50' });
      expect(rf.status, JSON.stringify(rf.body)).toBe(201);
      expect((await order(o.refused.id)).collectionStatus).toBe('REFUNDED');
      await expectBooksReconcile();
    });

    it('an order with a deposit cannot be cancelled until the money is given back', async () => {
      const r = await newOrder([{ variantId: v.b, quantity: 1 }], { customerName: 'أمل', phone: '01001001001' });
      await owner.post(`/orders/${r.body.id}/payments`, { methodId: m.CASH, amount: '20' });
      expect((await owner.post(`/orders/${r.body.id}/cancel`, { reason: 'تراجع' })).body.error.code).toBe('DEPOSIT_NOT_REFUNDED');
      await owner.post(`/orders/${r.body.id}/refunds`, { methodId: m.CASH, amount: '20' });
      expect((await owner.post(`/orders/${r.body.id}/cancel`, { reason: 'تراجع' })).status).toBe(200);
      await expectBooksReconcile();
    });
  });

  describe('carrier settlement', () => {
    it('collects COD minus fees into a cash box once; amounts must match; settled orders cannot be settled again', async () => {
      const pending = (await owner.get(`/shipping/settlements/pending?companyId=${bosta}`)).body as { id: string; codDue: string; shippingCost: string | null; status: string }[];
      expect(pending.map((p) => p.id).sort()).toEqual([o.a.id, o.deposit.id, o.partial.id, o.refused.id].sort());
      const companies = (await owner.get('/shipping/companies')).body;
      expect(companies[0].pendingCod).toBe((360 + 250 + Number(pending.find((p) => p.id === o.partial.id)!.codDue)).toFixed(2));
      const wrong = await owner.post('/shipping/settlements', { companyId: bosta, settlementDate: '2026-12-03', accountId: mainBox, lines: [{ orderId: o.a.id, collected: '300', fee: '45' }] });
      expect(wrong.body.error.code).toBe('COLLECTED_MISMATCH');
      const before = Number((await prisma.financialAccount.findUniqueOrThrow({ where: { id: mainBox } })).balance);
      const lines = pending.map((p) => ({ orderId: p.id, collected: p.codDue, fee: p.shippingCost ?? '45' }));
      const s = await owner.post('/shipping/settlements', { companyId: bosta, settlementDate: '2026-12-03', accountId: mainBox, lines });
      expect(s.status, JSON.stringify(s.body)).toBe(201);
      const collected = lines.reduce((t, l) => t + Number(l.collected), 0);
      const fees = lines.reduce((t, l) => t + Number(l.fee), 0);
      expect(Number(s.body.net)).toBeCloseTo(collected - fees, 2);
      expect(Number((await prisma.financialAccount.findUniqueOrThrow({ where: { id: mainBox } })).balance)).toBeCloseTo(before + collected - fees, 2);
      expect(await ledger(ACCOUNTS.CARRIER_RECEIVABLES)).toBe(0);
      expect(await ledger(ACCOUNTS.SHIPPING_FEES)).toBeCloseTo(fees, 2);
      expect((await order(o.a.id)).collectionStatus).toBe('COLLECTED_FROM_CARRIER');
      expect((await order(o.refused.id)).collectionStatus).toBe('REFUNDED');
      const again = await owner.post('/shipping/settlements', { companyId: bosta, settlementDate: '2026-12-03', accountId: mainBox, lines: [lines[0]] });
      expect(again.body.error.code).toBe('ALREADY_SETTLED');
      expect((await owner.get(`/shipping/settlements/pending?companyId=${bosta}`)).body).toHaveLength(0);
      await expect(prisma.shippingSettlementLine.updateMany({ data: { fee: 0 } })).rejects.toThrow();
      await expectBooksReconcile();
    });
  });

  describe('permissions', () => {
    it('the shipping officer manages orders but cannot discount, refund or settle', async () => {
      const roles = (await owner.get('/roles')).body as { id: string; key: string }[];
      const branches = await owner.get('/branches');
      await owner.post('/users', { username: 'ship1', displayName: 'شحن', password: 'Temp1234pass', roleIds: [roles.find((r) => r.key === 'SHIPPING_OFFICER')!.id], branchIds: [branches.body[0].id] });
      const c = new Client(app);
      await c.login('ship1', 'Temp1234pass');
      await c.post('/auth/change-password', { currentPassword: 'Temp1234pass', newPassword: 'Final5678pass' });
      const ok = await c.post('/orders', { customerName: 'مي', phone: '01007007007', governorate: 'القاهرة', address: 'شارع فيصل 10', items: [{ variantId: v.b, quantity: 1 }] });
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      const disc = await c.post('/orders', { customerName: 'مي', phone: '01007007007', governorate: 'القاهرة', address: 'شارع فيصل 10', items: [{ variantId: v.b, quantity: 1, discount: { type: 'AMOUNT', value: '5' } }] });
      expect(disc.body.error.code).toBe('DISCOUNT_APPROVAL_REQUIRED');
      expect((await c.post(`/orders/${ok.body.id}/refunds`, { methodId: m.CASH, amount: '1' })).status).toBe(403);
      expect((await c.post('/shipping/settlements', { companyId: bosta, settlementDate: '2026-12-03', accountId: mainBox, lines: [] })).status).toBe(403);
      expect((await c.get('/treasury/accounts')).status).toBe(403);
      const audit = await prisma.auditLog.findMany({ where: { action: { startsWith: 'order.' } } });
      expect(new Set(audit.map((a) => a.action))).toEqual(new Set(['order.create', 'order.confirm', 'order.cancel', 'order.status', 'order.ship', 'order.deliver', 'order.payment', 'order.refund', 'order.reject', 'order.return_received']));
    });
  });
});
