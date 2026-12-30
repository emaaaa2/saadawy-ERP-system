import { INestApplication } from '@nestjs/common';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, accountBalance } from '../src/finance/ledger';
import { PrismaService } from '../src/prisma/prisma.service';
import { Client, createTestApp, resetDatabase, setupOwner } from './app';

/**
 * Phase 8 — products, variants, barcodes, inventory ledger, batches/FEFO, adjustments, stocktake,
 * import/export, images. Every scenario also checks that the inventory ledger account still equals the
 * valuation of stock on hand (no money appears or disappears).
 */
describe('catalog & inventory', () => {
  let app: INestApplication;
  let owner: Client;
  let prisma: PrismaService;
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

  /** Inventory account in the ledger must equal Σ on-hand × average cost of sellable stock. */
  async function expectLedgerMatchesStock() {
    const rows = await prisma.$queryRaw<{ v: string | null }[]>`
      SELECT SUM(b."onHand" * v."avgCost")::text AS v FROM inventory_balances b
      JOIN storage_locations l ON l.id = b."locationId" AND l.condition = 'SELLABLE'
      JOIN product_variants v ON v.id = b."variantId"`;
    const stockValue = Number(rows[0]?.v ?? 0);
    const ledger = Number((await accountBalance(prisma, ACCOUNTS.INVENTORY)).toString());
    expect(ledger).toBeCloseTo(stockValue, 2);
  }

  async function userWith(username: string, permissions: string[]) {
    const role = await owner.post('/roles', { nameAr: username, nameEn: username, permissions });
    expect(role.status, JSON.stringify(role.body)).toBe(201);
    const branches = await owner.get('/branches');
    const u = await owner.post('/users', {
      username,
      displayName: username,
      password: 'Temp1234pass',
      roleIds: [role.body.id],
      branchIds: [branches.body[0].id],
    });
    expect(u.status).toBe(201);
    const c = new Client(app);
    await c.login(username, 'Temp1234pass');
    await c.post('/auth/change-password', { currentPassword: 'Temp1234pass', newPassword: 'Final5678pass' });
    return c;
  }

  const simpleProduct = (over: Record<string, unknown> = {}) => ({
    nameAr: 'روج مات',
    purchaseCost: '50',
    profitPercent: '40',
    minStock: 3,
    variants: [{ barcodes: ['6223000000017'], openingStock: [{ quantity: 10 }] }],
    ...over,
  });

  describe('taxonomy', () => {
    it('creates categories, subcategories and brands, and rejects duplicates', async () => {
      const cat = await owner.post('/categories', { nameAr: 'مكياج' });
      expect(cat.status).toBe(201);
      const sub = await owner.post('/categories', { nameAr: 'شفاه', parentId: cat.body.id });
      expect(sub.status).toBe(201);
      const brand = await owner.post('/brands', { nameAr: 'إسنس', nameEn: 'Essence' });
      expect(brand.status).toBe(201);
      expect((await owner.post('/brands', { nameAr: 'إسنس' })).status).toBe(409);
      // Only one level of subcategories.
      expect((await owner.post('/categories', { nameAr: 'x', parentId: sub.body.id })).status).toBe(409);
      Object.assign(ids, { category: cat.body.id, sub: sub.body.id, brand: brand.body.id });
      const tree = await owner.get('/categories');
      expect(tree.body[0].children[0].nameAr).toBe('شفاه');
    });
  });

  describe('products', () => {
    it('creates a product with code 1000, internal barcode, derived price and opening stock', async () => {
      const res = await owner.post('/products', simpleProduct({ categoryId: ids.category, subcategoryId: ids.sub, brandId: ids.brand }));
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.code).toBe(1000);
      expect(res.body.salePrice).toBe('70.00'); // 50 × (1 + 40/100)
      const v = res.body.variants[0];
      expect(v.barcodes.map((b: { value: string }) => b.value).sort()).toEqual(['1000', '6223000000017']);
      expect(v.onHand).toBe(10);
      expect(v.avgCost).toBe('50.0000');
      ids.p1 = res.body.id;
      ids.p1v = v.id;
      expect(await accountBalance(prisma, ACCOUNTS.OPENING_BALANCES).then(String)).toBe('-500');
      await expectLedgerMatchesStock();
    });

    it('derives profit % from a manual price', async () => {
      const res = await owner.post('/products', simpleProduct({ nameAr: 'كريم', salePrice: '62.5', profitPercent: undefined, variants: [{}] }));
      expect(res.status).toBe(201);
      expect(res.body.code).toBe(1001);
      expect(res.body.variants[0].profitPercent).toBe('25.00');
    });

    it('rejects a duplicate barcode and does not burn a product code (gapless)', async () => {
      const dup = await owner.post('/products', simpleProduct({ nameAr: 'مكرر' }));
      expect(dup.status).toBe(409);
      expect(dup.body.error.code).toBe('BARCODE_TAKEN');
      expect(dup.body.error.message).toContain('1000');
      const ok = await owner.post('/products', simpleProduct({ nameAr: 'بعد المكرر', variants: [{}] }));
      expect(ok.body.code).toBe(1002);
    });

    it('creates variants with their own barcodes, prices and stock; scanning finds the exact variant', async () => {
      const res = await owner.post('/products', {
        nameAr: 'أحمر شفاه',
        purchaseCost: '40',
        salePrice: '80',
        variants: [
          { attributes: [{ type: 'COLOR', valueAr: 'أحمر' }, { type: 'SHADE', valueAr: '05' }], barcodes: ['111222333'], openingStock: [{ quantity: 4 }] },
          { attributes: [{ type: 'COLOR', valueAr: 'نود' }], salePrice: '85', barcodes: ['111222334'], openingStock: [{ quantity: 6 }] },
        ],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.code).toBe(1003);
      expect(res.body.hasVariants).toBe(true);
      expect(res.body.onHand).toBe(10);
      const internal = res.body.variants.map((v: { barcodes: { kind: string; value: string }[] }) => v.barcodes.find((b) => b.kind === 'INTERNAL')!.value);
      expect(internal).toEqual(['100301', '100302']);
      expect(res.body.variants[1].salePrice).toBe('85.00');
      ids.p3 = res.body.id;
      ids.p3v2 = res.body.variants[1].id;

      const scan = await owner.get('/products/lookup?barcode=111222334');
      expect(scan.body.variant.id).toBe(ids.p3v2);
      expect(scan.body.variant.available).toBe(6);
      const scanInternal = await owner.get('/products/lookup?barcode=100301');
      expect(scanInternal.body.variant.nameAr).toBe('أحمر / 05');
      await expectLedgerMatchesStock();
    });

    it('turns a single product into a variant product without losing its stock', async () => {
      const res = await owner.post(`/products/${ids.p1}/variants`, { attributes: [{ type: 'COLOR', valueAr: 'بيج' }] });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.hasVariants).toBe(true);
      expect(res.body.variants).toHaveLength(2);
      expect(res.body.variants[0].onHand).toBe(10);
      expect(res.body.variants[1].barcodes[0].value).toBe('100002');
    });

    it('hides purchase cost and profit from users without products.view_cost', async () => {
      const viewer = await userWith('viewer', ['products.view', 'inventory.view']);
      const p = await viewer.get(`/products/${ids.p1}`);
      expect(p.status).toBe(200);
      expect(p.body.variants[0].avgCost).toBeUndefined();
      expect(p.body.variants[0].profitPercent).toBeUndefined();
      const sum = await viewer.get('/inventory/summary');
      expect(sum.body.costValue).toBeNull();
      const hist = await viewer.get(`/products/${ids.p1}/price-history`);
      expect(hist.body[0].newCost).toBeUndefined();
      expect((await viewer.post('/products', simpleProduct({ variants: [{}] }))).status).toBe(403);
    });

    it('uses optimistic locking and requires products.change_price for price changes', async () => {
      const p = (await owner.get(`/products/${ids.p1}`)).body;
      const editor = await userWith('editor', ['products.view', 'products.update']);
      const forbidden = await editor.patch(`/products/${ids.p1}`, { version: p.version, salePrice: '75' });
      expect(forbidden.status).toBe(403);
      const ok = await editor.patch(`/products/${ids.p1}`, { version: p.version, nameEn: 'Matte lipstick' });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      const stale = await owner.patch(`/products/${ids.p1}`, { version: p.version, salePrice: '75' });
      expect(stale.status).toBe(409);
      expect(stale.body.error.code).toBe('VERSION_MISMATCH');
      const priced = await owner.patch(`/products/${ids.p1}`, { version: ok.body.version, salePrice: '75', reason: 'زيادة المورد' });
      expect(priced.body.salePrice).toBe('75.00');
      const hist = await owner.get(`/products/${ids.p1}/price-history`);
      expect(hist.body.some((h: { newPrice: string; reason: string }) => h.newPrice === '75' && h.reason === 'زيادة المورد')).toBe(true);
    });

    it('bulk-updates prices by percentage and records history', async () => {
      const res = await owner.post('/products/bulk-update', { productIds: [ids.p3], price: { mode: 'INCREASE_PERCENT', value: '10' }, reason: 'زيادة عامة' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const p = (await owner.get(`/products/${ids.p3}`)).body;
      expect(p.variants[0].salePrice).toBe('88.00');
      expect(p.variants[1].salePrice).toBe('93.50');
    });

    it('searches by name, code and any barcode, and filters by stock state', async () => {
      expect((await owner.get('/products?q=شفاه')).body.items.map((i: { code: number }) => i.code)).toContain(1003);
      expect((await owner.get('/products?q=1003')).body.items[0].code).toBe(1003);
      expect((await owner.get('/products?q=111222334')).body.items[0].code).toBe(1003);
      expect((await owner.get('/products?q=6223000000017')).body.items[0].code).toBe(1000);
      const out = await owner.get('/products?stock=OUT');
      expect(out.body.items.map((i: { code: number }) => i.code).sort()).toEqual([1001, 1002]);
      const attr = await owner.get(`/products?attribute=${encodeURIComponent('نود')}`);
      expect(attr.body.items.map((i: { code: number }) => i.code)).toEqual([1003]);
      const paged = await owner.get('/products?pageSize=2&page=2&sort=code');
      expect(paged.body.total).toBe(4);
      expect(paged.body.items.map((i: { code: number }) => i.code)).toEqual([1002, 1003]);
    });

    it('has quick filters (no original barcode, no cost, no photo, colours) and sorts by price', async () => {
      type Item = { code: number; hasVariants: boolean; images: unknown[]; variants: { salePrice: string; avgCost?: string; barcodes: { kind: string }[] }[] };
      const all = (await owner.get('/products?pageSize=50')).body.items as Item[];
      const codes = (items: Item[]) => items.map((i) => i.code).sort();
      const flag = async (f: string, client = owner) => (await client.get(`/products?pageSize=50&flag=${f}`)).body.items as Item[];

      expect(codes(await flag('NO_BARCODE'))).toEqual(codes(all.filter((p) => !p.variants.some((v) => v.barcodes.some((b) => b.kind !== 'INTERNAL')))));
      expect(codes(await flag('NO_BARCODE'))).not.toContain(1000);
      expect(codes(await flag('VARIANTS'))).toEqual(codes(all.filter((p) => p.hasVariants)));
      expect(codes(await flag('NO_IMAGE'))).toEqual(codes(all.filter((p) => p.images.length === 0)));
      expect(codes(await flag('NO_COST'))).toEqual(codes(all.filter((p) => p.variants.some((v) => Number(v.avgCost) === 0))));
      // Without products.view_cost the cost filter is ignored: it must not reveal which items cost nothing.
      const viewer = await userWith('flag-viewer', ['products.view']);
      expect((await flag('NO_COST', viewer)).length).toBe(all.length);
      expect((await owner.get('/products?flag=OTHER')).status).toBe(422);

      const cheap = ((await owner.get('/products?sort=price')).body.items as Item[]).map((p) => Number(p.variants[0]!.salePrice));
      expect(cheap.length).toBeGreaterThan(1);
      const dear = ((await owner.get('/products?sort=-price')).body.items as Item[]).map((p) => p.code);
      expect(dear).toEqual(((await owner.get('/products?sort=price')).body.items as Item[]).map((p) => p.code).reverse());
    });

    it('cannot archive a product that still has stock; the internal barcode cannot be removed', async () => {
      expect((await owner.post(`/products/${ids.p1}/archive`)).status).toBe(409);
      const p = (await owner.get(`/products/${ids.p1}`)).body;
      const internal = p.variants[0].barcodes.find((b: { kind: string }) => b.kind === 'INTERNAL');
      expect((await owner.delete(`/barcodes/${internal.id}`)).status).toBe(403);
    });
  });

  describe('inventory movements', () => {
    it('damage write-off reduces stock, keeps the goods in the damaged store at zero value and posts the loss', async () => {
      const res = await owner.post('/inventory/adjustments', {
        type: 'DAMAGE',
        reason: 'كسر أثناء العرض',
        lines: [{ variantId: ids.p1v, quantity: 2 }],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.number).toBe('ADJ-01-000001');
      expect(res.body.totalCost).toBe('-100.00');
      const p = (await owner.get(`/products/${ids.p1}`)).body;
      expect(p.variants[0].onHand).toBe(8);
      const dmg = await prisma.inventoryBalance.findFirst({ where: { variantId: ids.p1v, location: { condition: 'DAMAGED' } } });
      expect(dmg?.onHand).toBe(2);
      expect(String(await accountBalance(prisma, ACCOUNTS.INVENTORY_LOSSES))).toBe('100');
      await expectLedgerMatchesStock();
    });

    it('rejects taking more than available and changes nothing', async () => {
      const res = await owner.post('/inventory/adjustments', {
        type: 'LOSS',
        reason: 'فاقد',
        lines: [
          { variantId: ids.p3v2, quantity: 1 },
          { variantId: ids.p1v, quantity: 999 },
        ],
      });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('INSUFFICIENT_STOCK');
      expect((await owner.get(`/products/${ids.p3}`)).body.variants[1].onHand).toBe(6);
      await expectLedgerMatchesStock();
    });

    it('6 concurrent write-offs of 1 unit on 5 in stock: exactly 5 succeed', async () => {
      const p = await owner.post('/products', simpleProduct({ nameAr: 'تزامن', variants: [{ openingStock: [{ quantity: 5 }] }] }));
      const vid = p.body.variants[0].id;
      const results = await Promise.all(
        Array.from({ length: 6 }, () => owner.post('/inventory/adjustments', { type: 'LOSS', reason: 'اختبار تزامن', lines: [{ variantId: vid, quantity: 1 }] })),
      );
      expect(results.filter((r) => r.status === 201)).toHaveLength(5);
      expect(results.filter((r) => r.status === 409)).toHaveLength(1);
      expect((await owner.get(`/products/${p.body.id}`)).body.onHand).toBe(0);
      const numbers = results.filter((r) => r.status === 201).map((r) => r.body.number);
      expect(new Set(numbers).size).toBe(5);
      await expectLedgerMatchesStock();
    });

    it('expiry-tracked products need batches and are consumed FEFO, skipping expired batches for normal use', async () => {
      const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
      const noBatch = await owner.post('/products', simpleProduct({ nameAr: 'سيروم', tracksExpiry: true, variants: [{ openingStock: [{ quantity: 3 }] }] }));
      expect(noBatch.status).toBe(422);
      const res = await owner.post('/products', {
        nameAr: 'سيروم فيتامين سي',
        purchaseCost: '100',
        salePrice: '150',
        tracksExpiry: true,
        variants: [
          {
            openingStock: [
              { quantity: 3, batchNumber: 'OLD', expiryDate: day(-1) },
              { quantity: 5, batchNumber: 'SOON', expiryDate: day(20) },
              { quantity: 5, batchNumber: 'LATER', expiryDate: day(300) },
            ],
          },
        ],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const vid = res.body.variants[0].id;
      // A normal negative adjustment must not touch the expired batch: FEFO picks SOON.
      const adj = await owner.post('/inventory/adjustments', { type: 'ADJUSTMENT', reason: 'تصحيح', lines: [{ variantId: vid, quantity: -4 }] });
      expect(adj.status, JSON.stringify(adj.body)).toBe(201);
      let batches = (await owner.get(`/products/${res.body.id}`)).body.batches as { batchNumber: string; onHand: number }[];
      expect(Object.fromEntries(batches.map((b) => [b.batchNumber, b.onHand]))).toEqual({ OLD: 3, SOON: 1, LATER: 5 });
      // Expiry write-off takes the expired batch first.
      const exp = await owner.post('/inventory/adjustments', { type: 'EXPIRED', reason: 'منتهي الصلاحية', lines: [{ variantId: vid, quantity: 3 }] });
      expect(exp.status).toBe(201);
      batches = (await owner.get(`/products/${res.body.id}`)).body.batches;
      expect(Object.fromEntries(batches.map((b) => [b.batchNumber, b.onHand]))).toEqual({ SOON: 1, LATER: 5 });
      const expiring = await owner.get('/inventory/expiry?withinDays=60');
      expect(expiring.body.map((b: { batchNumber: string }) => b.batchNumber)).toEqual(['SOON']);
      const list = await owner.get('/products?expiry=SOON');
      expect(list.body.items.map((i: { code: number }) => i.code)).toContain(res.body.code);
      await expectLedgerMatchesStock();
    });

    it('movement history shows every change with the user', async () => {
      const mv = await owner.get(`/products/${ids.p1}/movements`);
      expect(mv.body.items.map((m: { type: string }) => m.type)).toEqual(expect.arrayContaining(['OPENING', 'DAMAGE']));
      expect(mv.body.items[0].userName).toBe('المالك');
    });
  });

  describe('stocktake', () => {
    it('counts by scanning, reviews variances and posts them on approval', async () => {
      const st = await owner.post('/stocktakes', { scope: 'BRAND', brandIds: [ids.brand] });
      expect(st.status, JSON.stringify(st.body)).toBe(201);
      expect((await owner.post('/stocktakes', { scope: 'FULL' })).status).toBe(409); // one open count per store
      // p1 variant 1 has 8 on hand: scan 6 times → shortage of 2.
      for (let i = 0; i < 6; i++) expect((await owner.post(`/stocktakes/${st.body.id}/counts`, { barcode: '6223000000017' })).status).toBe(200);
      // p1 variant 2 (beige) has 0: typed count of 3 → surplus.
      const p1 = (await owner.get(`/products/${ids.p1}`)).body;
      const set = await owner.post(`/stocktakes/${st.body.id}/counts`, { variantId: p1.variants[1].id, mode: 'SET', quantity: 3 });
      expect(set.body.difference).toBe(3);
      const detail = await owner.get(`/stocktakes/${st.body.id}`);
      expect(detail.body.stats).toMatchObject({ counted: 2, shortageQty: 2, surplusQty: 3, shortageValue: '100.00', surplusValue: '150.00' });

      const counter = await userWith('counter', ['stocktake.count', 'products.view']);
      expect((await counter.post(`/stocktakes/${st.body.id}/submit`)).status).toBe(200);
      expect((await counter.post(`/stocktakes/${st.body.id}/approve`, {})).status).toBe(403);
      const ok = await owner.post(`/stocktakes/${st.body.id}/approve`, {});
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect(ok.body).toMatchObject({ gain: '150.00', loss: '100.00', adjustedLines: 2 });
      const after = (await owner.get(`/products/${ids.p1}`)).body;
      expect(after.variants.map((v: { onHand: number }) => v.onHand)).toEqual([6, 3]);
      expect((await owner.post(`/stocktakes/${st.body.id}/approve`, {})).status).toBe(409); // not twice
      await expectLedgerMatchesStock();
    });
  });

  describe('import / export', () => {
    async function sheet(rows: (string | number)[][]) {
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('x');
      ws.addRow(['مجموعة الصنف', 'اسم الصنف عربي', 'البراند', 'النوع', 'سعر الشراء', 'سعر البيع', 'اللون', 'الباركود', 'رصيد البداية']);
      rows.forEach((r) => ws.addRow(r));
      return Buffer.from(await wb.xlsx.writeBuffer());
    }

    it('previews problems with row numbers and imports nothing if any row is wrong', async () => {
      const bad = await sheet([
        ['', 'ماسكرا', 'ميبلين', 'مكياج', '90', '150', '', '777000111', '4'],
        ['', '', '', '', '10', '', '', '777000111', ''],
      ]);
      const pre = await owner.agent.post('/api/v1/products-io/preview').set('X-CSRF-Token', owner.csrf).attach('file', bad, 'p.xlsx');
      expect(pre.status, JSON.stringify(pre.body)).toBe(200);
      expect(pre.body.valid).toBe(false);
      const fields = pre.body.issues.map((i: { row: number; field: string }) => `${i.row}:${i.field}`);
      expect(fields).toEqual(expect.arrayContaining(['3:nameAr', '3:barcodes', '3:salePrice']));
      const commit = await owner.agent.post('/api/v1/products-io/commit').set('X-CSRF-Token', owner.csrf).attach('file', bad, 'p.xlsx');
      expect(commit.status).toBe(422);
      expect(await prisma.product.count({ where: { nameAr: 'ماسكرا' } })).toBe(0);
    });

    it('imports products and variant groups, creating new brands and categories', async () => {
      const before = await prisma.product.count();
      const good = await sheet([
        ['', 'ماسكرا', 'ميبلين', 'مكياج', '90', '150', '', '777000111', '4'],
        ['G1', 'طلاء أظافر', 'ميبلين', 'أظافر', '20', '35', 'أحمر', '777000201|777000202', '10'],
        ['G1', 'طلاء أظافر', 'ميبلين', 'أظافر', '20', '35', 'وردي', '777000203', '7'],
      ]);
      const pre = await owner.agent.post('/api/v1/products-io/preview').set('X-CSRF-Token', owner.csrf).attach('file', good, 'p.xlsx');
      expect(pre.body.valid, JSON.stringify(pre.body.issues)).toBe(true);
      expect(pre.body.summary).toMatchObject({ products: 2, variants: 3, newBrands: ['ميبلين'], newCategories: ['أظافر'] });
      const commit = await owner.agent.post('/api/v1/products-io/commit').set('X-CSRF-Token', owner.csrf).attach('file', good, 'p.xlsx');
      expect(commit.status, JSON.stringify(commit.body)).toBe(200);
      expect(await prisma.product.count()).toBe(before + 2);
      const polish = (await owner.get('/products?q=777000202')).body.items[0];
      expect(polish.variants).toHaveLength(2);
      expect(polish.onHand).toBe(17);
      await expectLedgerMatchesStock();
    });

    it('exports xlsx/csv for allowed users only, with formula-injection protection', async () => {
      const x = await owner.get('/products-io/export?format=xlsx').buffer(true);
      expect(x.status).toBe(200);
      expect(x.headers['content-type']).toContain('spreadsheetml');
      const csv = await owner.get('/products-io/export?format=csv');
      expect(csv.status).toBe(200);
      expect(csv.text.charCodeAt(0)).toBe(0xfeff);
      expect(csv.text).toContain('ماسكرا');
      const viewer = new Client(app);
      await viewer.login('viewer', 'Final5678pass');
      expect((await viewer.get('/products-io/export')).status).toBe(403);
    });

    it('takes its own export back without errors or changes, and applies edits to existing products', async () => {
      const send = (step: string, file: Buffer, name: string) => owner.agent.post(`/api/v1/products-io/${step}`).set('X-CSRF-Token', owner.csrf).attach('file', file, name);
      const tricky = await prisma.product.findFirstOrThrow({ where: { nameAr: 'ماسكرا' } });
      await prisma.product.update({ where: { id: tricky.id }, data: { nameAr: '-ماسكرا, "سوداء"' } });
      const xlsx = (await owner.get('/products-io/export?format=xlsx').buffer(true).parse((res, cb) => {
        const parts: Buffer[] = [];
        res.on('data', (d: Buffer) => parts.push(d));
        res.on('end', () => cb(null, Buffer.concat(parts)));
      })).body as Buffer;
      const csv = Buffer.from((await owner.get('/products-io/export?format=csv')).text, 'utf8');
      for (const [file, name] of [[xlsx, 'p.xlsx'], [csv, 'p.csv']] as const) {
        const pre = await send('preview', file, name);
        expect(pre.body.issues, name).toEqual([]);
        expect(pre.body.summary, name).toMatchObject({ products: 0, updated: 0, ignored: 0 });
      }

      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(xlsx as unknown as ArrayBuffer);
      const ws = wb.worksheets[0]!;
      const col = (h: string) => (ws.getRow(1).values as string[]).indexOf(h);
      ws.eachRow((r) => {
        if (r.getCell(col('كود الصنف')).value !== tricky.code) return;
        r.getCell(col('سعر البيع')).value = 175.5;
        r.getCell(col('الرصيد')).value = 999;
      });
      const edited = Buffer.from(await wb.xlsx.writeBuffer());
      expect((await send('preview', edited, 'p.xlsx')).body.summary).toMatchObject({ updated: 1, ignored: 1 });
      const done = await send('commit', edited, 'p.xlsx');
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      expect(done.body).toMatchObject({ created: 0, updated: 1 });
      const after = (await owner.get(`/products/${tricky.id}`)).body;
      expect(Number(after.salePrice)).toBe(175.5);
      expect(after.nameAr).toBe('-ماسكرا, "سوداء"');
      expect(after.onHand).toBe(4); // stock never comes from a file
      await expectLedgerMatchesStock();
    });
  });

  describe('images', () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6364f8ffff3f0005fe02fea7d6a4cf0000000049454e44ae426082', 'hex');

    it('accepts real images only and serves them to signed-in users', async () => {
      const up = await owner.agent.post(`/api/v1/products/${ids.p1}/images`).set('X-CSRF-Token', owner.csrf).attach('file', png, 'a.png');
      expect(up.status, JSON.stringify(up.body)).toBe(201);
      expect(up.body.isPrimary).toBe(true);
      const fake = await owner.agent
        .post(`/api/v1/products/${ids.p1}/images`)
        .set('X-CSRF-Token', owner.csrf)
        .attach('file', Buffer.from('<script>alert(1)</script>'), 'evil.png');
      expect(fake.status).toBe(422);
      const file = await owner.get(`/files/${up.body.path}`);
      expect(file.status).toBe(200);
      expect(file.headers['content-type']).toBe('image/png');
      expect((await new Client(app).get(`/files/${up.body.path}`)).status).toBe(401);
      expect((await owner.get('/files/products/..%2F..%2F.env')).status).toBe(404);
      const variant = await owner.post(`/variants/${ids.p1v}/image`, { imageId: up.body.id });
      expect(variant.status).toBe(200);
    });
  });

  describe('settings & audit', () => {
    it('serves label settings with defaults and restricts changes', async () => {
      const s = await owner.get('/settings/printing.barcodeLabel');
      expect(s.body.value).toMatchObject({ widthMm: 28, heightMm: 38, orientation: 'landscape' });
      const viewer = new Client(app);
      await viewer.login('viewer', 'Final5678pass');
      expect((await viewer.get('/settings/printing.barcodeLabel')).status).toBe(200);
      expect((await viewer.agent.put('/api/v1/settings/printing.barcodeLabel').set('X-CSRF-Token', viewer.csrf).send({ value: s.body.value })).status).toBe(403);
      const upd = await owner.agent
        .put('/api/v1/settings/printing.barcodeLabel')
        .set('X-CSRF-Token', owner.csrf)
        .send({ value: { ...s.body.value, widthMm: 40 } });
      expect(upd.body.value.widthMm).toBe(40);
      const invalid = await owner.agent
        .put('/api/v1/settings/printing.barcodeLabel')
        .set('X-CSRF-Token', owner.csrf)
        .send({ value: { ...s.body.value, widthMm: 1 } });
      expect(invalid.status).toBe(422);
    });

    it('audits catalog and stock operations and the chain stays intact', async () => {
      const logs = await owner.get('/audit-logs?pageSize=200');
      const actions = new Set(logs.body.items.map((i: { action: string }) => i.action));
      for (const a of ['product.create', 'product.price_change', 'product.bulk_price_change', 'inventory.adjust', 'stocktake.approve', 'product.import', 'settings.update']) {
        expect(actions.has(a), a).toBe(true);
      }
      expect((await owner.get('/audit-logs/verify')).body.brokenAtId).toBeNull();
    });
  });
});
