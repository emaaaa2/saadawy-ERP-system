import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, accountBalance } from '../src/finance/ledger';
import { PrismaService } from '../src/prisma/prisma.service';
import { Client, createTestApp, OWNER, resetDatabase, setupOwner } from './app';

/**
 * Phase 10 — POS: devices & shifts, idempotent sales with split payments and change, discount limits with supervisor
 * approval, held invoices, customers, returns / exchange / cancellation, FEFO at the till, shift closing.
 * Books must reconcile after every money/stock scenario.
 */
describe('point of sale', () => {
  let app: INestApplication;
  let owner: Client;
  let prisma: PrismaService;
  let deviceId: string;
  let shiftId: string;
  const m: Record<string, string> = {}; // payment methods by kind
  const v: Record<string, string> = {}; // variant ids
  const inv: Record<string, { id: string; number: string; items: { id: string }[] }> = {};

  const at = (c: Client) => ({
    sell: (body: object, key = randomUUID()) => c.post('/pos/invoices', body).set('X-Device-Id', deviceId).set('Idempotency-Key', key),
    ret: (body: object, key = randomUUID()) => c.post('/returns', body).set('X-Device-Id', deviceId).set('Idempotency-Key', key),
  });
  const cash = (amount: string) => ({ methodId: m.CASH, amount });
  const onHand = async (variantId: string) =>
    (await prisma.inventoryBalance.findFirst({ where: { variantId, location: { condition: 'SELLABLE' } } }))?.onHand ?? 0;
  // The box of the cashier who opened the till's latest shift (cash boxes belong to cashiers, not devices).
  const boxBalance = async () => {
    const shift = await prisma.shift.findFirstOrThrow({ where: { deviceId }, orderBy: { openedAt: 'desc' } });
    return (await prisma.financialAccount.findUniqueOrThrow({ where: { id: shift.cashAccountId } })).balance.toFixed(2);
  };

  async function expectBooksReconcile() {
    const [s] = await prisma.$queryRaw<{ v: string | null }[]>`
      SELECT SUM(b."onHand" * v."avgCost")::text AS v FROM inventory_balances b
      JOIN storage_locations l ON l.id = b."locationId" AND l.condition = 'SELLABLE'
      JOIN product_variants v ON v.id = b."variantId"`;
    expect(Number(await accountBalance(prisma, ACCOUNTS.INVENTORY))).toBeCloseTo(Number(s?.v ?? 0), 2);
    for (const b of await prisma.financialAccount.findMany({ include: { ledgerAccount: true } })) {
      expect(Number(await accountBalance(prisma, b.ledgerAccount.code)), b.name).toBeCloseTo(Number(b.balance), 2);
    }
    expect(Number(await accountBalance(prisma, ACCOUNTS.EXCHANGE_CLEARING))).toBeCloseTo(0, 2);
    const [tb] = await prisma.$queryRaw<{ d: string; c: string }[]>`SELECT SUM(debit)::text d, SUM(credit)::text c FROM journal_lines`;
    expect(tb!.d).toBe(tb!.c);
  }

  async function makeUser(username: string, roleKey: string) {
    const roles = (await owner.get('/roles')).body as { id: string; key: string }[];
    const branches = await owner.get('/branches');
    await owner.post('/users', { username, displayName: username, password: 'Temp1234pass', roleIds: [roles.find((r) => r.key === roleKey)!.id], branchIds: [branches.body[0].id] });
    const c = new Client(app);
    await c.login(username, 'Temp1234pass');
    await c.post('/auth/change-password', { currentPassword: 'Temp1234pass', newPassword: 'Final5678pass' });
    return c;
  }

  beforeAll(async () => {
    await resetDatabase();
    app = await createTestApp();
    prisma = app.get(PrismaService);
    owner = (await setupOwner(app)).client;
    for (const pm of (await owner.get('/pos/payment-methods')).body) m[pm.kind] = pm.id;
    const a = await owner.post('/products', { nameAr: 'روج', purchaseCost: '50', salePrice: '100', maxDiscountPercent: '10', variants: [{ barcodes: ['5000000000001'], openingStock: [{ quantity: 10 }] }] });
    const b = await owner.post('/products', { nameAr: 'كريم', purchaseCost: '90', salePrice: '150', maxDiscountPercent: '10', variants: [{ openingStock: [{ quantity: 10 }] }] });
    const c = await owner.post('/products', { nameAr: 'آخر قطع', purchaseCost: '10', salePrice: '20', variants: [{ openingStock: [{ quantity: 5 }] }] });
    v.a = a.body.variants[0].id;
    v.b = b.body.variants[0].id;
    v.c = c.body.variants[0].id;
  });
  afterAll(async () => {
    await app?.close();
  });

  describe('devices & shifts', () => {
    it('payment methods are seeded; COD is not offered at the till', async () => {
      expect(Object.keys(m).sort()).toEqual(['CARD', 'CASH', 'E_WALLET', 'INSTAPAY']);
    });

    it('a cashier device gets its own cash box; selling needs a device and an open shift', async () => {
      const d = await owner.post('/devices', { code: 'C1', name: 'كاشير 1' });
      expect(d.status, JSON.stringify(d.body)).toBe(201);
      deviceId = d.body.id;
      const noDevice = await owner.post('/pos/invoices', { lines: [{ variantId: v.a, quantity: 1 }], payments: [cash('100')] }).set('Idempotency-Key', randomUUID());
      expect(noDevice.status).toBe(428);
      expect(noDevice.body.error.code).toBe('DEVICE_REQUIRED');
      const noShift = await at(owner).sell({ lines: [{ variantId: v.a, quantity: 1 }], payments: [cash('100')] });
      expect(noShift.status).toBe(428);
      expect(noShift.body.error.code).toBe('SHIFT_REQUIRED');
    });

    it('opens one shift per device', async () => {
      const s = await owner.post('/shifts/open', { countedCash: '0' }).set('X-Device-Id', deviceId);
      expect(s.status, JSON.stringify(s.body)).toBe(201);
      expect(s.body.number).toBe('SHF-01-000001');
      shiftId = s.body.id;
      expect((await owner.post('/shifts/open', { countedCash: '0' }).set('X-Device-Id', deviceId)).status).toBe(409);
    });

    it("the shift's cash goes into the cashier's own box; one cashier cannot have two open shifts", async () => {
      const shift = await prisma.shift.findUniqueOrThrow({ where: { id: shiftId }, include: { cashAccount: true } });
      const me = (await owner.get('/auth/me')).body.user as { id: string; displayName: string };
      expect(shift.cashAccount).toMatchObject({ userId: me.id, type: 'CASH_BOX', name: `خزنة ${me.displayName}` });
      const current = await owner.get('/shifts/current').set('X-Device-Id', deviceId);
      expect(current.body.myBox.id).toBe(shift.cashAccountId);
      // The same cashier on a second till: refused while the first shift is open, and no second box is made.
      const second = (await owner.post('/devices', { code: 'C9', name: 'جهاز تاني' })).body.id;
      const again = await owner.post('/shifts/open', { countedCash: '0' }).set('X-Device-Id', second);
      expect(again.status).toBe(409);
      expect(again.body.error.message).toContain('C1');
      expect(await prisma.financialAccount.count({ where: { userId: me.id } })).toBe(1);
      await owner.patch(`/devices/${second}`, { status: 'INACTIVE' });
    });
  });

  describe('selling', () => {
    it('posts a sale in one go: number, stock, cost, cash with change, journal', async () => {
      // The till shows the coming number while selling; asking for it reserves nothing.
      const next = () => owner.get('/pos/next-number').set('X-Device-Id', deviceId);
      expect((await next()).body.number).toBe('1000');
      expect((await next()).body.number).toBe('1000');
      expect((await owner.get('/pos/next-number')).status).toBe(428);
      const r = await at(owner).sell({ lines: [{ variantId: v.a, quantity: 2 }], payments: [cash('250')] });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.number).toBe('1000');
      expect((await next()).body.number).toBe('1001');
      expect(r.body.grandTotal).toBe('200');
      expect(r.body.changeDue).toBe('50');
      expect(r.body.costTotal).toBe('100');
      expect(r.body.items[0].unitCost).toBe('50');
      expect(await onHand(v.a)).toBe(8);
      expect(await boxBalance()).toBe('200.00');
      inv.first = r.body;
      await expectBooksReconcile();
    });

    it('is idempotent: retrying the same request never sells twice', async () => {
      const key = randomUUID();
      const one = await at(owner).sell({ lines: [{ variantId: v.a, quantity: 1 }], payments: [cash('100')] }, key);
      const two = await at(owner).sell({ lines: [{ variantId: v.a, quantity: 1 }], payments: [cash('100')] }, key);
      expect(one.status).toBe(201);
      expect(two.status).toBe(200);
      expect(two.body.number).toBe(one.body.number);
      expect(await onHand(v.a)).toBe(7);
      const noKey = await owner.post('/pos/invoices', { lines: [{ variantId: v.a, quantity: 1 }] }).set('X-Device-Id', deviceId);
      expect(noKey.status).toBe(400);
    });

    it('splits a payment between cash and InstaPay; refuses underpayment and non-cash overpayment', async () => {
      const r = await at(owner).sell({ lines: [{ variantId: v.a, quantity: 1 }], payments: [cash('50'), { methodId: m.INSTAPAY, amount: '50', reference: 'IP-1' }] });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.payments).toHaveLength(2);
      const instapay = await prisma.financialAccount.findFirstOrThrow({ where: { type: 'INSTAPAY' } });
      expect(instapay.balance.toFixed(2)).toBe('50.00');
      expect((await at(owner).sell({ lines: [{ variantId: v.a, quantity: 1 }], payments: [cash('99')] })).body.error.code).toBe('UNDERPAID');
      expect((await at(owner).sell({ lines: [{ variantId: v.a, quantity: 1 }], payments: [{ methodId: m.CARD, amount: '120' }] })).body.error.code).toBe('OVERPAID_NONCASH');
      await expectBooksReconcile();
    });

    it('creates the customer once per phone number', async () => {
      const r1 = await at(owner).sell({ lines: [{ variantId: v.b, quantity: 1 }], customer: { name: 'منى', phone: '01012345678' }, payments: [cash('150')] });
      const r2 = await at(owner).sell({ lines: [{ variantId: v.b, quantity: 1 }], customer: { phone: '+20 10 1234 5678' }, payments: [cash('150')] });
      expect(r1.body.customer.code).toBe(1);
      expect(r2.body.customer.id).toBe(r1.body.customer.id);
      expect(r2.body.customerName).toBe('منى');
      inv.mona = r1.body;
    });

    it('6 cashiers selling the last 5 units at once: exactly 5 invoices, consecutive numbers, no negative stock', async () => {
      const results = await Promise.all(Array.from({ length: 6 }, () => at(owner).sell({ lines: [{ variantId: v.c, quantity: 1 }], payments: [cash('20')] })));
      const ok = results.filter((r) => r.status === 201);
      expect(ok).toHaveLength(5);
      expect(results.find((r) => r.status !== 201)!.body.error.code).toBe('INSUFFICIENT_STOCK');
      expect(await onHand(v.c)).toBe(0);
      const nums = ok.map((r) => Number(r.body.number)).sort((x, y) => x - y);
      expect(nums[4]! - nums[0]!).toBe(4); // gapless even though one sale failed
      expect(new Set(ok.map((r) => r.body.number)).size).toBe(5); // never two invoices with one number
      const shown = (await owner.get('/pos/next-number').set('X-Device-Id', deviceId)).body.number;
      expect(Number(shown)).toBe(nums[4]! + 1);
      await expectBooksReconcile();
    });
  });

  describe('discounts', () => {
    let cashier: Client;
    it('a cashier may discount up to the product limit', async () => {
      cashier = await makeUser('cashier1', 'CASHIER');
      const ok = await at(cashier).sell({ lines: [{ variantId: v.a, quantity: 1, discount: { type: 'PERCENT', value: '10' } }], payments: [cash('90')] });
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      expect(ok.body.grandTotal).toBe('90');
    });

    it('above the limit needs a supervisor approval token', async () => {
      const over = await at(cashier).sell({ lines: [{ variantId: v.a, quantity: 1 }], invoiceDiscount: { type: 'AMOUNT', value: '25' }, payments: [cash('75')] });
      expect(over.status).toBe(403);
      expect(over.body.error.code).toBe('DISCOUNT_APPROVAL_REQUIRED');
      const badApproval = await cashier.post('/auth/approve-override', { username: 'cashier1', password: 'Final5678pass', permission: 'sales.discount.override' });
      expect(badApproval.status).toBe(403);
      const approval = await cashier.post('/auth/approve-override', { username: OWNER.username, password: OWNER.password, permission: 'sales.discount.override' });
      expect(approval.status, JSON.stringify(approval.body)).toBe(200);
      const ok = await at(cashier).sell({ lines: [{ variantId: v.a, quantity: 1 }], invoiceDiscount: { type: 'AMOUNT', value: '25' }, payments: [cash('75')], approvalToken: approval.body.token });
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      expect(ok.body.discountApprovedByName).toBe('المالك');
      const forged = await at(cashier).sell({ lines: [{ variantId: v.a, quantity: 1 }], invoiceDiscount: { type: 'AMOUNT', value: '25' }, payments: [cash('75')], approvalToken: approval.body.token.slice(0, -2) + 'xx' });
      expect(forged.status).toBe(403);
    });

    it('cashiers cannot see cost or profit on invoices and cannot return without approval', async () => {
      const r = await cashier.get(`/invoices/${inv.first!.id}`);
      expect(r.body.costTotal).toBeUndefined();
      expect(r.body.items[0].unitCost).toBeUndefined();
      const ret = await at(cashier).ret({ invoiceId: inv.first!.id, lines: [{ salesItemId: inv.first!.items[0]!.id, quantity: 1 }], reason: 'مقاس' });
      expect(ret.status).toBe(403);
      expect(ret.body.error.code).toBe('RETURN_APPROVAL_REQUIRED');
    });
  });

  describe('held invoices', () => {
    it('holding does not touch stock; completing it posts and clears the held copy', async () => {
      const before = await onHand(v.a);
      const h = await owner.post('/pos/held', { lines: [{ variantId: v.a, quantity: 3 }], label: 'عميلة تنتظر' }).set('X-Device-Id', deviceId);
      expect(h.status, JSON.stringify(h.body)).toBe(201);
      expect(await onHand(v.a)).toBe(before);
      const list = await owner.get('/pos/held').set('X-Device-Id', deviceId);
      expect(list.body.map((x: { id: string }) => x.id)).toContain(h.body.id);
      const sale = await at(owner).sell({ lines: [{ variantId: v.a, quantity: 3 }], payments: [cash('300')], heldInvoiceId: h.body.id });
      expect(sale.status).toBe(201);
      expect((await owner.get('/pos/held').set('X-Device-Id', deviceId)).body.map((x: { id: string }) => x.id)).not.toContain(h.body.id);
      expect(await onHand(v.a)).toBe(before - 3);
    });
  });

  describe('returns, exchange, cancellation', () => {
    it('partial return of sellable goods: stock back at original cost, cash refunded, profit reversed', async () => {
      const boxBefore = Number(await boxBalance());
      const stockBefore = await onHand(v.a);
      const r = await at(owner).ret({ invoiceId: inv.first!.id, lines: [{ salesItemId: inv.first!.items[0]!.id, quantity: 1 }], reason: 'لم يعجب العميل' });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.number).toBe('RET-01-000001');
      expect(r.body.refundTotal).toBe('100.00');
      expect(await onHand(v.a)).toBe(stockBefore + 1);
      expect(Number(await boxBalance())).toBeCloseTo(boxBefore - 100, 2);
      await expectBooksReconcile();
    });

    it('cannot return more than was sold (counting earlier returns)', async () => {
      const r = await at(owner).ret({ invoiceId: inv.first!.id, lines: [{ salesItemId: inv.first!.items[0]!.id, quantity: 2 }], reason: 'كثير' });
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe('OVER_RETURN');
    });

    it('damaged returns go to the damaged store and the cost becomes a loss', async () => {
      const stockBefore = await onHand(v.a);
      const r = await at(owner).ret({ invoiceId: inv.first!.id, lines: [{ salesItemId: inv.first!.items[0]!.id, quantity: 1, condition: 'DAMAGED' }], reason: 'مكسور' });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(await onHand(v.a)).toBe(stockBefore);
      const dmg = await prisma.inventoryBalance.findFirst({ where: { variantId: v.a, location: { condition: 'DAMAGED' } } });
      expect(dmg?.onHand).toBe(1);
      expect(Number(await accountBalance(prisma, ACCOUNTS.INVENTORY_LOSSES))).toBeCloseTo(50, 2);
      await expectBooksReconcile();
    });

    it('exchange: returned value pays for the new item first, the customer pays the difference', async () => {
      const boxBefore = Number(await boxBalance());
      const r = await at(owner).ret({
        invoiceId: inv.mona!.id,
        lines: [{ salesItemId: inv.mona!.items[0]!.id, quantity: 1 }],
        reason: 'استبدال بلون آخر',
        exchange: { lines: [{ variantId: v.a, quantity: 2 }], payments: [cash('100')] },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.cashRefund).toBe('0.00');
      const ex = await owner.get(`/invoices/${r.body.exchangeInvoiceId}`);
      expect(ex.body.grandTotal).toBe('200');
      expect(ex.body.creditTotal).toBe('150');
      expect(Number(await boxBalance())).toBeCloseTo(boxBefore + 50, 2); // paid 100, change 50
      await expectBooksReconcile();
    });

    it('cancelling an invoice is a documented full return; it cannot be cancelled twice', async () => {
      const sale = await at(owner).sell({ lines: [{ variantId: v.b, quantity: 2 }], payments: [cash('300')] });
      const stockBefore = await onHand(v.b);
      const c = await owner.post(`/invoices/${sale.body.id}/cancel`, { reason: 'خطأ في الكاشير' }).set('X-Device-Id', deviceId);
      expect(c.status, JSON.stringify(c.body)).toBe(200);
      expect(c.body.returnNumber).toMatch(/^RET-01-/);
      expect(await onHand(v.b)).toBe(stockBefore + 2);
      const again = await owner.post(`/invoices/${sale.body.id}/cancel`, { reason: 'مرة أخرى' }).set('X-Device-Id', deviceId);
      expect(again.status).toBe(409);
      expect((await owner.get(`/invoices/${sale.body.id}`)).body.status).toBe('CANCELLED');
      await expectBooksReconcile();
    });

    it('lists every return with its type, invoice and refund; filters by type and invoice number', async () => {
      const all = await owner.get('/returns');
      expect(all.status, JSON.stringify(all.body)).toBe(200);
      expect(all.body.total).toBe(4); // partial, damaged, exchange, cancellation
      const kinds = (all.body.items as { kind: string }[]).map((r) => r.kind).sort();
      expect(kinds).toEqual(['CANCEL', 'EXCHANGE', 'FULL', 'PARTIAL']); // the damaged return took the last piece of the first invoice
      const first = (all.body.items as { number: string; refundTotal: string; cashRefund: string; pieces: number; itemNames: string[]; invoice: { number: string } }[]).find(
        (r) => r.number === 'RET-01-000001',
      )!;
      expect(first).toMatchObject({ refundTotal: '100.00', cashRefund: '100.00', pieces: 1, invoice: { number: inv.first!.number } });
      expect(first.itemNames).toHaveLength(1);
      const cancels = await owner.get('/returns?kind=CANCEL');
      expect(cancels.body.items.map((r: { kind: string }) => r.kind)).toEqual(['CANCEL']);
      expect((await owner.get('/returns?kind=FULL')).body.total).toBe(1); // the cancellation is not counted as a customer return
      const byInvoice = await owner.get(`/returns?q=${inv.first!.number}`);
      expect(byInvoice.body.total).toBe(2);
      expect(Number(all.body.totals.refund)).toBeGreaterThan(0);
    });

    describe('by item code', () => {
      const approve = async () => (await owner.post('/auth/approve-override', { username: OWNER.username, password: OWNER.password, permission: 'sales.return.create' })).body.token as string;
      const without = (c: Client, body: object, key = randomUUID()) => c.post('/returns/without-invoice', body).set('X-Device-Id', deviceId).set('Idempotency-Key', key);

      let clerk: Client;
      let lost: string; // an item with stock of its own
      beforeAll(async () => {
        clerk = await makeUser('clerk2', 'CASHIER');
        const p = await owner.post('/products', { nameAr: 'ماسكرا', purchaseCost: '50', salePrice: '100', maxDiscountPercent: '50', variants: [{ barcodes: ['5000000000777'], openingStock: [{ quantity: 10 }] }] });
        lost = p.body.variants[0].id;
      });

      it('finds the invoices an item can still be returned from, by barcode or item number, with what was paid', async () => {
        const sale = await at(owner).sell({ lines: [{ variantId: lost, quantity: 2 }], invoiceDiscount: { type: 'AMOUNT', value: '20' }, payments: [cash('180')] });
        expect(sale.status, JSON.stringify(sale.body)).toBe(201);
        const r = await owner.get('/returns/by-item?code=5000000000777');
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(r.body.items).toHaveLength(1);
        expect(r.body.sales[0]).toMatchObject({ invoiceId: sale.body.id, variantId: lost, sold: 2, returnable: 2, unitPaid: '90.00' });
        const byCode = await owner.get(`/returns/by-item?code=${r.body.items[0].code}`);
        expect(byCode.body).toEqual(r.body);
        expect((await owner.get('/returns/by-item?code=nothing')).body).toEqual({ items: [], sales: [], moreSales: false });
        await owner.post(`/invoices/${sale.body.id}/cancel`, { reason: 'تنظيف' }).set('X-Device-Id', deviceId);
        expect((await owner.get('/returns/by-item?code=5000000000777')).body.sales.map((s: { invoiceId: string }) => s.invoiceId)).not.toContain(sale.body.id);
      });

      it('without an invoice: refused without approval even for the owner; one approval works once', async () => {
        const body = { lines: [{ variantId: lost, quantity: 2 }], reason: 'الإيصال ضايع', customerName: 'سارة', customerPhone: '01099998888' };
        const no = await without(owner, body);
        expect(no.status).toBe(403);
        expect(no.body.error.code).toBe('RETURN_APPROVAL_REQUIRED');
        const boxBefore = Number(await boxBalance());
        const stockBefore = await onHand(lost);
        const token = await approve();
        const key = randomUUID();
        const r = await without(clerk, { ...body, approvalToken: token }, key);
        expect(r.status, JSON.stringify(r.body)).toBe(201);
        expect(r.body).toMatchObject({ refundTotal: '200.00', cashRefund: '200.00', voucherCode: null });
        expect(await onHand(lost)).toBe(stockBefore + 2);
        expect(Number(await boxBalance())).toBeCloseTo(boxBefore - 200, 2);
        await expectBooksReconcile();
        // The same request again is the same return; another return needs another approval.
        expect((await without(clerk, { ...body, approvalToken: token }, key)).body.number).toBe(r.body.number);
        expect((await without(clerk, { ...body, approvalToken: token })).status).toBe(403);
        expect(await onHand(lost)).toBe(stockBefore + 2);

        const list = await owner.get('/returns?kind=NO_INVOICE');
        expect(list.body.total).toBe(1);
        expect(list.body.items[0]).toMatchObject({ number: r.body.number, kind: 'NO_INVOICE', invoice: null, customerName: 'سارة', pieces: 2, itemNames: ['ماسكرا'] });
        expect((await owner.get('/returns?q=01099998888')).body.total).toBe(1);
        expect((await owner.get('/returns?kind=PARTIAL')).body.items.every((x: { invoice: unknown }) => x.invoice)).toBe(true);
        expect((await clerk.get('/returns')).body.items.some((x: { kind: string }) => x.kind === 'NO_INVOICE')).toBe(true);
        expect((await owner.get(`/returns/${r.body.id}`)).status).toBe(200);
      });

      it('damaged goods become a loss; a voucher can replace the money', async () => {
        const stockBefore = await onHand(v.b);
        const boxBefore = await boxBalance();
        const loss = Number(await accountBalance(prisma, ACCOUNTS.INVENTORY_LOSSES));
        const r = await without(owner, { lines: [{ variantId: v.b, quantity: 1, condition: 'DAMAGED' }], reason: 'مكسور', voucherExpiresAt: '2099-12-31', approvalToken: await approve() });
        expect(r.status, JSON.stringify(r.body)).toBe(201);
        expect(r.body).toMatchObject({ cashRefund: '0.00', voucherRefund: '150.00' });
        expect(r.body.voucherCode).toMatch(/^SV-/);
        expect(await onHand(v.b)).toBe(stockBefore);
        expect(await boxBalance()).toBe(boxBefore);
        expect(Number(await accountBalance(prisma, ACCOUNTS.INVENTORY_LOSSES))).toBeCloseTo(loss + 90, 2);
        await expectBooksReconcile();
      });

      it('an item with no cost yet is refused and leaves nothing behind; the approval still works after the refusal', async () => {
        const p = await owner.post('/products', { nameAr: 'من غير تكلفة', salePrice: '40', variants: [{}] });
        const token = await approve();
        const before = await prisma.return.count();
        const r = await without(owner, { lines: [{ variantId: p.body.variants[0].id, quantity: 1 }], reason: 'تجربة', approvalToken: token });
        expect(r.status, JSON.stringify(r.body)).toBe(409);
        expect(r.body.error.code).toBe('NO_COST');
        expect(await prisma.return.count()).toBe(before);
        expect((await without(owner, { lines: [{ variantId: v.b, quantity: 1 }], reason: 'تجربة', approvalToken: token })).status).toBe(201);
      });

      it('sales reports count returns without an invoice', async () => {
        const to = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
        const from = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
        const total = Number((await prisma.return.aggregate({ _sum: { refundTotal: true } }))._sum.refundTotal);
        for (const [key, col] of [['sales.daily', 'returns'], ['sales.byProduct', 'returns'], ['sales.byCashier', 'returns'], ['sales.returns', 'refund']] as const) {
          const r = await owner.get(`/reports/${key}?from=${from}&to=${to}`);
          expect(r.status, JSON.stringify(r.body)).toBe(200);
          expect((r.body.rows as Record<string, string>[]).reduce((a, x) => a + Number(x[col]), 0), key).toBeCloseTo(total, 2);
        }
      });

      it('the database refuses a return without an invoice that nobody approved', async () => {
        const some = await prisma.return.findFirstOrThrow({ where: { invoiceId: null } });
        await expect(prisma.return.create({ data: { ...some, id: randomUUID(), number: 'X-1', idempotencyKey: randomUUID(), approvedById: null } })).rejects.toThrow(/returns_without_invoice_approved/);
      });
    });

    it('returns and payments are immutable', async () => {
      await expect(prisma.$executeRawUnsafe(`UPDATE returns SET reason = 'x'`)).rejects.toThrow(/append-only/);
      await expect(prisma.$executeRawUnsafe(`DELETE FROM payments`)).rejects.toThrow(/append-only/);
    });
  });

  describe('expiry at the till', () => {
    it('sells the earliest valid batch and never an expired one', async () => {
      const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
      const p = await owner.post('/products', {
        nameAr: 'سيروم',
        purchaseCost: '100',
        salePrice: '200',
        tracksExpiry: true,
        variants: [{ openingStock: [{ quantity: 2, batchNumber: 'OLD', expiryDate: day(-3) }, { quantity: 1, batchNumber: 'SOON', expiryDate: day(10) }, { quantity: 5, batchNumber: 'LATE', expiryDate: day(400) }] }],
      });
      const vid = p.body.variants[0].id;
      const r = await at(owner).sell({ lines: [{ variantId: vid, quantity: 2 }], payments: [cash('400')] });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      const batches = Object.fromEntries(((await owner.get(`/products/${p.body.id}`)).body.batches as { batchNumber: string; onHand: number }[]).map((b) => [b.batchNumber, b.onHand]));
      expect(batches).toEqual({ OLD: 2, LATE: 4 });
      const tooMany = await at(owner).sell({ lines: [{ variantId: vid, quantity: 5 }], payments: [cash('1000')] });
      expect(tooMany.status).toBe(409);
      expect(tooMany.body.error.code).toBe('INSUFFICIENT_BATCH_STOCK');
      await expectBooksReconcile();
    });
  });

  describe('closing the shift', () => {
    it('shows the shift summary, books the shortage at closing and blocks further sales', async () => {
      const cur = await owner.get('/shifts/current').set('X-Device-Id', deviceId);
      expect(cur.body.shift.id).toBe(shiftId);
      expect(cur.body.shift.sales.invoices).toBeGreaterThan(5);
      const expected = Number(cur.body.shift.expectedNow);
      // Wallet, InstaPay and both card machines are counted too; InstaPay shows 5 less than the shift took.
      const methods = cur.body.shift.methods as { methodId: string; kind: string; nameEn: string; expected: string }[];
      expect(methods.map((x) => x.nameEn)).toEqual(expect.arrayContaining(['E-wallet', 'InstaPay', 'Fawry machine', 'Paymob machine']));
      const insta = methods.find((x) => x.kind === 'INSTAPAY')!;
      expect(Number(insta.expected)).toBeGreaterThanOrEqual(50);
      const methodCounts = methods.map((x) => ({ methodId: x.methodId, counted: x.kind === 'INSTAPAY' ? (Number(x.expected) - 5).toFixed(2) : x.expected }));
      const close = await owner.post(`/shifts/${shiftId}/close`, { countedCash: (expected - 10).toFixed(2), methodCounts });
      expect(close.status, JSON.stringify(close.body)).toBe(200);
      expect(close.body.difference).toBe('-10');
      const counted = close.body.methods as { kind: string; difference: string }[];
      expect(counted.find((x) => x.kind === 'INSTAPAY')!.difference).toBe('-5.00');
      expect(counted.filter((x) => x.kind !== 'INSTAPAY').every((x) => x.difference === '0.00')).toBe(true);
      // Recorded for review only: the shortage booked is the cash one alone.
      expect(await boxBalance()).toBe((expected - 10).toFixed(2));
      expect(Number(await accountBalance(prisma, ACCOUNTS.SHIFT_SHORTAGE))).toBeCloseTo(10, 2);
      const approve = await owner.post(`/shifts/${shiftId}/approve`);
      expect(approve.body.approvedByName).toBe('المالك');
      const after = await at(owner).sell({ lines: [{ variantId: v.a, quantity: 1 }], payments: [cash('100')] });
      expect(after.body.error.code).toBe('SHIFT_REQUIRED');
      await expectBooksReconcile();
    });
  });

  describe('invoices', () => {
    it('finds invoices by number and customer phone, counts reprints, and audits the till', async () => {
      const byNum = await owner.get(`/invoices?q=${inv.first!.number}`);
      expect(byNum.body.items[0].id).toBe(inv.first!.id);
      const byPhone = await owner.get('/invoices?q=01012345678');
      expect(byPhone.body.items.length).toBeGreaterThanOrEqual(2);
      await owner.post(`/invoices/${inv.first!.id}/printed`);
      const p2 = await owner.post(`/invoices/${inv.first!.id}/printed`);
      expect(p2.body.printCount).toBe(2);
      const logs = await owner.get('/audit-logs?pageSize=200');
      const actions = new Set(logs.body.items.map((i: { action: string }) => i.action));
      for (const a of ['sale.post', 'sale.return', 'sale.exchange', 'sale.cancel', 'sale.reprint', 'shift.open', 'shift.close', 'auth.override_approved', 'sale.hold']) expect(actions.has(a), a).toBe(true);
      expect((await owner.get('/audit-logs/verify')).body.brokenAtId).toBeNull();
    });
  });
});
