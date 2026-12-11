import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, accountBalance } from '../src/finance/ledger';
import { computeLanded } from '../src/purchasing/purchases.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { Client, createTestApp, resetDatabase, setupOwner } from './app';

/**
 * Phase 9 — suppliers, purchase invoices with landed cost, partial receipts, payments from the cash box,
 * purchase returns. After each money/stock scenario the ledger must still reconcile with stock and cash.
 */
describe('suppliers & purchasing', () => {
  let app: INestApplication;
  let owner: Client;
  let prisma: PrismaService;
  let cashId: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    await resetDatabase();
    app = await createTestApp();
    prisma = app.get(PrismaService);
    owner = (await setupOwner(app)).client;
  });
  afterAll(async () => {
    await app?.close();
  });

  async function expectBooksReconcile() {
    const [s] = await prisma.$queryRaw<{ v: string | null }[]>`
      SELECT SUM(b."onHand" * v."avgCost")::text AS v FROM inventory_balances b
      JOIN storage_locations l ON l.id = b."locationId" AND l.condition = 'SELLABLE'
      JOIN product_variants v ON v.id = b."variantId"`;
    expect(Number(await accountBalance(prisma, ACCOUNTS.INVENTORY))).toBeCloseTo(Number(s?.v ?? 0), 2);
    // Every cash box's running balance equals its ledger account.
    const boxes = await prisma.financialAccount.findMany({ include: { ledgerAccount: true } });
    for (const b of boxes) expect(Number(await accountBalance(prisma, b.ledgerAccount.code))).toBeCloseTo(Number(b.balance), 2);
    // Trial balance.
    const [tb] = await prisma.$queryRaw<{ d: string; c: string }[]>`SELECT SUM(debit)::text d, SUM(credit)::text c FROM journal_lines`;
    expect(tb!.d).toBe(tb!.c);
  }

  const supplierBalance = async (id: string) => (await owner.get(`/suppliers/${id}`)).body.balance as string;

  describe('landed cost maths', () => {
    it('spreads invoice discount and extra costs so lines add up exactly', () => {
      const r = computeLanded({
        items: [
          { quantity: 3, unitCost: '33.33', discount: '0' },
          { quantity: 7, unitCost: '10', discount: '5' },
        ],
        invoiceDiscount: '10',
        extraCosts: '25',
      });
      expect(r.subtotal.toFixed(2)).toBe('169.99');
      expect(r.grandTotal.toFixed(2)).toBe('179.99'); // 169.99 − 5 − 10 + 25
      expect(r.lines.reduce((a, l) => a.plus(l.landedTotal), r.lines[0]!.landedTotal.minus(r.lines[0]!.landedTotal)).toFixed(2)).toBe('179.99');
    });
  });

  describe('cash box & suppliers', () => {
    it('every branch has a main cash box, funded by a capital deposit', async () => {
      const acc = await owner.get('/financial-accounts');
      // One main cash box per branch (wallet / InstaPay / card accounts are seeded too since phase 10).
      const boxes = acc.body.filter((a: { type: string; isDefault: boolean }) => a.type === 'CASH_BOX' && a.isDefault);
      expect(boxes).toHaveLength(1);
      expect(boxes[0].balance).toBe('0.00');
      cashId = boxes[0].id;
      const dep = await owner.post('/treasury/vouchers', { type: 'DEPOSIT', purpose: 'CAPITAL', toAccountId: cashId, amount: '5000', description: 'رأس مال افتتاحي' });
      expect(dep.status, JSON.stringify(dep.body)).toBe(201);
      expect(dep.body.number).toBe('DEP-01-000001');
      await expectBooksReconcile();
    });

    it('lists suppliers when there are none yet, and when a search matches nothing', async () => {
      const empty = await owner.get('/suppliers');
      expect(empty.status, JSON.stringify(empty.body)).toBe(200);
      expect(empty.body).toEqual([]);
    });

    it('creates suppliers with opening balances and refuses duplicate phones', async () => {
      const s = await owner.post('/suppliers', { name: 'شركة الجمال', phone: '01011112222', paymentTermsDays: 30, openingBalance: '1000' });
      expect(s.status, JSON.stringify(s.body)).toBe(201);
      expect(s.body.code).toBe(1);
      expect(s.body.phone).toBe('201011112222');
      expect(s.body.balance).toBe('1000.00');
      ids.s1 = s.body.id;
      expect((await owner.post('/suppliers', { name: 'مكرر', phone: '+20 101 111 2222' })).status).toBe(409);
      const s2 = await owner.post('/suppliers', { name: 'مورد مدين', openingBalance: '-200' });
      expect(s2.body.balance).toBe('-200.00');
      ids.s2 = s2.body.id;
      const none = await owner.get('/suppliers?q=' + encodeURIComponent('مفيش مورد بالاسم ده'));
      expect(none.status, JSON.stringify(none.body)).toBe(200);
      expect(none.body).toEqual([]);
    });
  });

  describe('purchase invoice lifecycle', () => {
    it('drafts a purchase with landed cost, due date from payment terms, and optimistic locking', async () => {
      const a = await owner.post('/products', { nameAr: 'كريم أساس', purchaseCost: '50', salePrice: '90', variants: [{ openingStock: [{ quantity: 10 }] }] });
      const b = await owner.post('/products', { nameAr: 'سيروم', purchaseCost: '100', salePrice: '160', tracksExpiry: true, variants: [{}] });
      ids.va = a.body.variants[0].id;
      ids.pa = a.body.id;
      ids.vb = b.body.variants[0].id;
      const res = await owner.post('/purchases', {
        supplierId: ids.s1,
        supplierInvoiceNo: 'INV-777',
        purchaseDate: '2026-11-01',
        invoiceDiscount: '20',
        extraCosts: '30',
        items: [
          { variantId: ids.va, quantity: 10, unitCost: '60' },
          { variantId: ids.vb, quantity: 4, unitCost: '110', discount: '40' },
        ],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.number).toBe('PUR-01-000001');
      expect(res.body.status).toBe('DRAFT');
      expect(res.body.grandTotal).toBe('1010'); // 600 + 440 − 40 − 20 + 30
      expect(res.body.dueDate.slice(0, 10)).toBe('2026-12-01');
      ids.p1 = res.body.id;
      const upd = await owner.patch(`/purchases/${ids.p1}`, {
        version: res.body.version,
        supplierId: ids.s1,
        purchaseDate: '2026-11-01',
        dueDate: '2026-11-15',
        invoiceDiscount: '20',
        extraCosts: '30',
        items: [
          { variantId: ids.va, quantity: 10, unitCost: '60' },
          { variantId: ids.vb, quantity: 4, unitCost: '110', discount: '40' },
        ],
      });
      expect(upd.status, JSON.stringify(upd.body)).toBe(200);
      const stale = await owner.patch(`/purchases/${ids.p1}`, { version: res.body.version, supplierId: ids.s1, purchaseDate: '2026-11-01', items: [{ variantId: ids.va, quantity: 1, unitCost: '1' }] });
      expect(stale.status).toBe(409);
    });

    it('receives partially at landed cost: moving average and supplier balance update together', async () => {
      const before = await supplierBalance(ids.s1);
      const p = (await owner.get(`/purchases/${ids.p1}`)).body;
      const itemA = p.items.find((i: { variantId: string }) => i.variantId === ids.va);
      const rec = await owner.post(`/purchases/${ids.p1}/receive`, { lines: [{ itemId: itemA.id, quantity: 4 }] });
      expect(rec.status, JSON.stringify(rec.body)).toBe(200);
      expect(rec.body.status).toBe('PARTIALLY_RECEIVED');
      const a = rec.body.items.find((i: { variantId: string }) => i.variantId === ids.va);
      // 600 − invoice-discount share 20×600/1000 = 12 → 588; + extra-cost share 30×588/980 = 18 → 606 (fixed at confirmation)
      expect(a.landedTotal).toBe('606');
      expect(a.landedUnitCost).toBe('60.6');
      expect(a.receivedQty).toBe(4);
      const prod = (await owner.get(`/products/${ids.pa}`)).body;
      expect(prod.variants[0].onHand).toBe(14);
      // (10 × 50 + 4 × 60.6) / 14 = 53.0286
      expect(Number(prod.variants[0].avgCost)).toBeCloseTo(53.0286, 3);
      expect(Number(await supplierBalance(ids.s1)) - Number(before)).toBeCloseTo(242.4, 2);
      await expectBooksReconcile();
    });

    it('refuses over-receipt and needs a batch for expiry-tracked items', async () => {
      const p = (await owner.get(`/purchases/${ids.p1}`)).body;
      const itemA = p.items.find((i: { variantId: string }) => i.variantId === ids.va);
      const itemB = p.items.find((i: { variantId: string }) => i.variantId === ids.vb);
      const over = await owner.post(`/purchases/${ids.p1}/receive`, { lines: [{ itemId: itemA.id, quantity: 7 }] });
      expect(over.status).toBe(409);
      expect(over.body.error.code).toBe('OVER_RECEIPT');
      const noBatch = await owner.post(`/purchases/${ids.p1}/receive`, { lines: [{ itemId: itemB.id, quantity: 4 }] });
      expect(noBatch.status).toBe(422);
      expect(noBatch.body.error.code).toBe('BATCH_REQUIRED');
      const withBatch = await owner.post(`/purchases/${ids.p1}/receive`, { lines: [{ itemId: itemB.id, quantity: 4, batchNumber: 'B-26', expiryDate: '2028-01-01' }] });
      expect(withBatch.status, JSON.stringify(withBatch.body)).toBe(200);
    });

    it('receiving the rest completes the invoice and the received value equals the invoice total exactly', async () => {
      const res = await owner.post(`/purchases/${ids.p1}/receive`, {});
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.status).toBe('RECEIVED');
      expect(res.body.receivedTotal).toBe(res.body.grandTotal);
      expect(Number(await supplierBalance(ids.s1))).toBeCloseTo(1000 + 1010, 2);
      await expectBooksReconcile();
      expect((await owner.post(`/purchases/${ids.p1}/cancel`, {})).status).toBe(409);
    });

    it('pays the invoice from the cash box, never more than what is left', async () => {
      const pay = await owner.post(`/purchases/${ids.p1}/payments`, { accountId: cashId, amount: '400', reference: 'ك-1' });
      expect(pay.status, JSON.stringify(pay.body)).toBe(201);
      expect(pay.body.number).toBe('SPY-01-000001');
      const p = (await owner.get(`/purchases/${ids.p1}`)).body;
      expect(p.paidTotal).toBe('400');
      expect(p.remaining).toBe('610.00');
      expect((await owner.get('/financial-accounts')).body.find((a: { id: string }) => a.id === cashId).balance).toBe('4600.00');
      const over = await owner.post(`/purchases/${ids.p1}/payments`, { accountId: cashId, amount: '611' });
      expect(over.status).toBe(409);
      expect(over.body.error.code).toBe('OVERPAYMENT');
      await expectBooksReconcile();
    });

    it('returns goods: stock leaves at average cost, supplier debited at landed cost, variance booked', async () => {
      const p = (await owner.get(`/purchases/${ids.p1}`)).body;
      const itemA = p.items.find((i: { variantId: string }) => i.variantId === ids.va);
      const before = Number(await supplierBalance(ids.s1));
      const ret = await owner.post(`/purchases/${ids.p1}/returns`, { lines: [{ itemId: itemA.id, quantity: 2 }], reason: 'عيب تصنيع' });
      expect(ret.status, JSON.stringify(ret.body)).toBe(201);
      expect(ret.body.number).toBe('PRT-01-000001');
      expect(Number(await supplierBalance(ids.s1))).toBeCloseTo(before - Number(ret.body.total), 2);
      expect((await owner.get(`/products/${ids.pa}`)).body.variants[0].onHand).toBe(18);
      const over = await owner.post(`/purchases/${ids.p1}/returns`, { lines: [{ itemId: itemA.id, quantity: 9 }], reason: 'كثير' });
      expect(over.status).toBe(409);
      expect(over.body.error.code).toBe('OVER_RETURN');
      await expectBooksReconcile();
    });

    it('the supplier statement matches the balance line by line', async () => {
      const st = await owner.get(`/suppliers/${ids.s1}/statement`);
      expect(st.status).toBe(200);
      expect(st.body.closing).toBe(await supplierBalance(ids.s1));
      const types = st.body.lines.map((l: { refType: string }) => l.refType);
      expect(types).toEqual(expect.arrayContaining(['SUPPLIER_OPENING', 'PURCHASE_RECEIPT', 'SUPPLIER_PAYMENT', 'PURCHASE_RETURN']));
    });

    it('a draft can be cancelled; overdue invoices are flagged on the supplier', async () => {
      const d = await owner.post('/purchases', { supplierId: ids.s2, purchaseDate: '2026-11-20', items: [{ variantId: ids.va, quantity: 1, unitCost: '50' }] });
      const c = await owner.post(`/purchases/${d.body.id}/cancel`, { reason: 'خطأ' });
      expect(c.body.status).toBe('CANCELLED');
      const list = await owner.get('/suppliers');
      const s1 = list.body.find((s: { id: string }) => s.id === ids.s1);
      expect(Number(s1.overdueAmount)).toBeGreaterThan(0); // due 2026-11-15, not fully paid
      const due = await owner.get('/purchases?due=OVERDUE');
      expect(due.body.items.map((p: { id: string }) => p.id)).toEqual([ids.p1]);
    });
  });

  describe('safety', () => {
    it('a cash box can never go negative, even with simultaneous payments', async () => {
      const s = await owner.post('/suppliers', { name: 'مورد تزامن', openingBalance: '10000' });
      const box = (await owner.get('/financial-accounts')).body.find((a: { id: string }) => a.id === cashId);
      // Spend the box down to exactly 300.
      const spend = Number(box.balance) - 300;
      if (spend > 0) expect((await owner.post(`/suppliers/${s.body.id}/payments`, { accountId: cashId, amount: spend.toFixed(2) })).status).toBe(201);
      const results = await Promise.all(Array.from({ length: 4 }, () => owner.post(`/suppliers/${s.body.id}/payments`, { accountId: cashId, amount: '100' })));
      expect(results.filter((r) => r.status === 201)).toHaveLength(3);
      const failed = results.find((r) => r.status !== 201)!;
      expect(failed.body.error.code).toBe('INSUFFICIENT_FUNDS');
      expect((await owner.get('/financial-accounts')).body.find((a: { id: string }) => a.id === cashId).balance).toBe('0.00');
      await expectBooksReconcile();
    });

    it('supplier payments are immutable, and purchasing requires its permission', async () => {
      await expect(prisma.$executeRawUnsafe(`UPDATE supplier_payments SET amount = 1`)).rejects.toThrow(/append-only/);
      const role = await owner.post('/roles', { nameAr: 'مخزن', nameEn: 'Store', permissions: ['inventory.view', 'products.view'] });
      const branches = await owner.get('/branches');
      await owner.post('/users', { username: 'store1', displayName: 'store', password: 'Temp1234pass', roleIds: [role.body.id], branchIds: [branches.body[0].id] });
      const c = new Client(app);
      await c.login('store1', 'Temp1234pass');
      await c.post('/auth/change-password', { currentPassword: 'Temp1234pass', newPassword: 'Final5678pass' });
      expect((await c.get('/purchases')).status).toBe(403);
      expect((await c.post('/treasury/vouchers', { type: 'DEPOSIT', purpose: 'CAPITAL', toAccountId: cashId, amount: '1', description: 'تجربة' })).status).toBe(403);
    });

    it('audits purchasing operations', async () => {
      const logs = await owner.get('/audit-logs?pageSize=200&action=');
      const actions = new Set(logs.body.items.map((i: { action: string }) => i.action));
      for (const a of ['supplier.create', 'purchase.create', 'purchase.receive', 'supplier.payment', 'purchase.return', 'purchase.cancel', 'finance.deposit']) {
        expect(actions.has(a), a).toBe(true);
      }
    });
  });
});
