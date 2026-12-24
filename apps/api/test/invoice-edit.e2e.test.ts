import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, accountBalance } from '../src/finance/ledger';
import { PrismaService } from '../src/prisma/prisma.service';
import { backdateInvoice, Client, createTestApp, resetDatabase, setupOwner } from './app';

/**
 * Editing an issued invoice (owner's spec §9): admins only; number and date never change; stock, cash boxes, books,
 * reports and vouchers follow by the difference; the invoice before and after is kept.
 */
describe('invoice editing', () => {
  let app: INestApplication;
  let owner: Client;
  let prisma: PrismaService;
  let branchId: string;
  let deviceId: string;
  let boxId: string;
  let mainBoxId: string;
  const m: Record<string, string> = {};
  let a: string; // cost 100, price 300
  let b: string; // cost 50, price 120
  let tracked: string; // expiry-tracked, two batches

  const sell = async (body: object) => {
    const r = await owner.post('/pos/invoices', body).set('X-Device-Id', deviceId).set('Idempotency-Key', randomUUID());
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body;
  };
  type Inv = { id: string; number: string; editCount: number; items: { id: string; variantId: string; quantity: number; unitPrice: string; lineDiscount: string }[]; payments: { method: { id: string }; amount: string; reference: string | null }[] };
  /** The invoice as the edit screen sends it back when nothing was touched. */
  const body = (inv: Inv, patch: object = {}) => ({
    editCount: inv.editCount,
    lines: inv.items.map((i) => ({ itemId: i.id, variantId: i.variantId, quantity: i.quantity, unitPrice: i.unitPrice, discount: Number(i.lineDiscount) ? { type: 'AMOUNT', value: i.lineDiscount } : null })),
    payments: inv.payments.map((p) => ({ methodId: p.method.id, amount: p.amount, reference: p.reference })),
    ...patch,
  });
  const edit = (inv: Inv, patch: object = {}, as = owner) => as.post(`/invoices/${inv.id}/edit`, body(inv, patch));
  const cash = (amount: string) => ({ methodId: m.CASH!, amount });
  const stock = async (variantId: string) => (await prisma.inventoryBalance.findFirstOrThrow({ where: { variantId, onHand: { gt: 0 } } })).onHand;
  const box = async (id = boxId) => Number((await prisma.financialAccount.findUniqueOrThrow({ where: { id } })).balance);
  const ledger = async (code: string) => Number(await accountBalance(prisma, code));

  beforeAll(async () => {
    await resetDatabase();
    app = await createTestApp();
    prisma = app.get(PrismaService);
    ({ client: owner, branchId } = await setupOwner(app));
    for (const pm of (await owner.get('/pos/payment-methods')).body) m[pm.kind] = pm.id;
    const product = async (nameAr: string, purchaseCost: string, salePrice: string, extra: object = {}, openingStock: object[] = [{ quantity: 50 }]) => {
      const p = await owner.post('/products', { nameAr, purchaseCost, salePrice, ...extra, variants: [{ openingStock }] });
      expect(p.status, JSON.stringify(p.body)).toBe(201);
      return p.body.variants[0].id as string;
    };
    a = await product('بارفان', '100', '300');
    b = await product('روج', '50', '120');
    tracked = await product('كريم', '10', '40', { tracksExpiry: true }, [
      { quantity: 2, batchNumber: 'B1', expiryDate: '2030-01-01' },
      { quantity: 10, batchNumber: 'B2', expiryDate: '2031-01-01' },
    ]);
    deviceId = (await owner.post('/devices', { code: 'C1', name: 'كاشير 1' })).body.id;
    await owner.post('/shifts/open', { countedCash: '0' }).set('X-Device-Id', deviceId);
    boxId = (await prisma.shift.findFirstOrThrow({ where: { deviceId } })).cashAccountId;
    mainBoxId = (await prisma.financialAccount.findFirstOrThrow({ where: { type: 'CASH_BOX', isDefault: true } })).id;
  });
  afterAll(async () => {
    await app?.close();
  });

  // After every test, whatever was edited: books balance, each box equals its ledger account, and so does the stock.
  afterEach(async () => {
    const [tb] = await prisma.$queryRaw<{ d: string; c: string }[]>`SELECT SUM(debit)::text d, SUM(credit)::text c FROM journal_lines`;
    expect(tb!.d).toBe(tb!.c);
    for (const acc of await prisma.financialAccount.findMany({ include: { ledgerAccount: true } })) expect(await ledger(acc.ledgerAccount.code), acc.name).toBeCloseTo(Number(acc.balance), 2);
    const [inv] = await prisma.$queryRaw<{ sales: number; cost: number; bad: bigint }[]>`
      SELECT SUM("grandTotal")::float8 AS sales, SUM("costTotal")::float8 AS cost,
        COUNT(*) FILTER (WHERE "grandTotal" - "creditTotal" - "voucherApplied" <> COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p."invoiceId" = sales_invoices.id), 0)) AS bad
      FROM sales_invoices WHERE status IN ('POSTED', 'CANCELLED')`;
    expect(-(await ledger(ACCOUNTS.SALES))).toBeCloseTo(inv!.sales, 2);
    expect(Number(inv!.bad)).toBe(0); // payments always add up to what was due
    const [value] = await prisma.$queryRaw<{ v: number }[]>`SELECT SUM(quantity * "unitCost")::float8 AS v FROM inventory_movements`;
    expect(await ledger(ACCOUNTS.INVENTORY)).toBeCloseTo(value!.v, 1);
    const drift = await prisma.$queryRaw<object[]>`
      SELECT s."variantId" FROM (SELECT "variantId", SUM("onHand") q FROM inventory_balances GROUP BY 1) s
      JOIN (SELECT "variantId", SUM(quantity) q FROM inventory_movements GROUP BY 1) mv USING ("variantId") WHERE s.q <> mv.q`;
    expect(drift).toEqual([]);
  });

  it('changes quantities, price, products and discounts: only the difference moves; number and date stay; history is kept', async () => {
    const sale = await sell({ lines: [{ variantId: a, quantity: 2 }, { variantId: b, quantity: 1 }], customer: { name: 'منى', phone: '01012345678' }, payments: [cash('1000')] });
    expect(sale.grandTotal).toBe('720');
    const [sa, sb, st, cashBefore] = [await stock(a), await stock(b), await stock(tracked), await box()];
    const found = await owner.get(`/pos/invoices/by-number/${sale.number}`);
    expect(found.status, JSON.stringify(found.body)).toBe(200);
    expect(found.body.invoice.id).toBe(sale.id);

    // a: 2 → 1 at 280 with 10% off = 252; b removed; tracked: 3 new at 40 = 120; 22 off the whole invoice → 350.
    const r = await edit(sale, {
      lines: [
        { itemId: sale.items[0].id, variantId: a, quantity: 1, unitPrice: '280', discount: { type: 'PERCENT', value: '10' } },
        { variantId: tracked, quantity: 3, unitPrice: '40' },
      ],
      invoiceDiscount: { type: 'AMOUNT', value: '22' },
      customer: { name: 'منى أحمد', phone: '01012345678' },
      payments: [cash('350')],
      reason: 'غلطة في الأصناف',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ number: sale.number, postedAt: sale.postedAt, grandTotal: '350', lineDiscountTotal: '28', invoiceDiscountTotal: '22', customerName: 'منى أحمد', editCount: 1, paidTotal: '350', changeDue: '0' });
    expect(r.body.payments.map((p: { amount: string }) => p.amount)).toEqual(['350']);
    expect([await stock(a), await stock(b), await stock(tracked)]).toEqual([sa + 1, sb + 1, st - 3]);
    expect(await box()).toBeCloseTo(cashBefore - 370, 2);
    expect(r.body.edits).toHaveLength(1);
    expect(r.body.edits[0]).toMatchObject({ editNo: 1, reason: 'غلطة في الأصناف', createdByName: 'المالك', before: { total: '720.00', customerName: 'منى' }, after: { total: '350.00', customerName: 'منى أحمد' } });
    expect(await prisma.auditLog.count({ where: { action: 'sale.edit', entityId: sale.id } })).toBe(1);

    // Expiry-tracked goods taken off go back to the very batches they came from (2 of B1, 1 of B2).
    const off = await edit(r.body, { lines: [{ itemId: sale.items[0].id, variantId: a, quantity: 1, unitPrice: '280', discount: null }], payments: [cash('280')] });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    const left = await prisma.$queryRaw<{ n: string; q: number }[]>`SELECT b."batchNumber" n, bb."onHand" q FROM batch_balances bb JOIN batches b ON b.id = bb."batchId" WHERE b."variantId" = ${tracked}::uuid ORDER BY 1`;
    expect(left).toEqual([{ n: 'B1', q: 2 }, { n: 'B2', q: 10 }]);
  });

  it('moves the payment to another method, and the cash to another box', async () => {
    const sale = await sell({ lines: [{ variantId: a, quantity: 1 }], payments: [cash('300')] });
    const before = await box();
    const wallet = await prisma.paymentMethod.findFirstOrThrow({ where: { kind: 'E_WALLET' } });
    const walletBefore = await box(wallet.financialAccountId!);
    const r = await edit(sale, { payments: [{ methodId: wallet.id, amount: '300', reference: 'W-1' }] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.payments).toHaveLength(1);
    expect(r.body.payments[0]).toMatchObject({ amount: '300', reference: 'W-1', method: { kind: 'E_WALLET' } });
    expect(await box()).toBeCloseTo(before - 300, 2);
    expect(await box(wallet.financialAccountId!)).toBeCloseTo(walletBefore + 300, 2);
    expect((await owner.post(`/invoices/${sale.id}/edit`, body(r.body, { payments: [{ methodId: wallet.id, amount: '400' }] }))).body.error.code).toBe('OVERPAID_NONCASH');

    const mainBefore = await box(mainBoxId);
    const back = await edit(r.body, { payments: [cash('300')], cashAccountId: mainBoxId });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(await box(mainBoxId)).toBeCloseTo(mainBefore + 300, 2);
    // Without naming a box again, the cash stays in the box it was moved to.
    const more = await edit(back.body, { lines: [{ itemId: sale.items[0].id, variantId: a, quantity: 1, unitPrice: '310' }], payments: [cash('310')] });
    expect(more.status, JSON.stringify(more.body)).toBe(200);
    expect(await box(mainBoxId)).toBeCloseTo(mainBefore + 310, 2);
  });

  it('a sale and its edit are booked on the day of the invoice; a closed month cannot be edited', async () => {
    const sale = await sell({ lines: [{ variantId: a, quantity: 1 }], payments: [cash('300')] });
    // The database itself refuses to change an issue date or number.
    await expect(prisma.salesInvoice.update({ where: { id: sale.id }, data: { postedAt: new Date(0) } })).rejects.toThrow(/cannot change/);
    await expect(prisma.salesInvoice.update({ where: { id: sale.id }, data: { number: '5' } })).rejects.toThrow(/cannot change/);
    await backdateInvoice(prisma, sale.id, 3);
    const r = await edit(sale, { lines: [{ itemId: sale.items[0].id, variantId: a, quantity: 2, unitPrice: '300' }], payments: [cash('600')] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const dates = await prisma.journalEntry.findMany({ where: { refId: sale.id }, orderBy: { number: 'desc' }, select: { entryDate: true } });
    expect(dates[0]!.entryDate.toISOString().slice(0, 10)).toBe(new Date(Date.now() - 3 * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' }));
    expect(r.body.postedAt.slice(0, 10)).not.toBe(sale.postedAt.slice(0, 10)); // still the (back-dated) issue date

    const close = await prisma.periodClose.create({ data: { closedThrough: dates[0]!.entryDate, closedById: randomUUID() } });
    expect((await edit(r.body, { payments: [{ methodId: m.INSTAPAY!, amount: '600' }] })).body.error.code).toBe('PERIOD_CLOSED');
    await prisma.periodClose.update({ where: { id: close.id }, data: { reopenedAt: new Date(), reopenedById: randomUUID() } });
  });

  it('refusals leave everything as it was: stale screen, short payment, no stock, too big a discount, nothing changed', async () => {
    const sale = await sell({ lines: [{ variantId: a, quantity: 1 }], payments: [cash('300')] });
    const state = async () => JSON.stringify([await stock(a), await box(), await prisma.journalEntry.count(), await prisma.invoiceEdit.count(), await prisma.payment.count()]);
    const was = await state();
    const line = (quantity: number, extra: object = {}) => ({ lines: [{ itemId: sale.items[0].id, variantId: a, quantity, unitPrice: '300', ...extra }] });
    expect((await edit({ ...sale, editCount: 3 }, {})).body.error.code).toBe('INVOICE_CHANGED');
    expect((await edit(sale, line(2))).body.error.code).toBe('UNDERPAID');
    expect((await edit(sale, { ...line(5000), payments: [cash('1500000')] })).body.error.code).toBe('INSUFFICIENT_STOCK');
    expect((await edit(sale, line(1, { discount: { type: 'AMOUNT', value: '301' } }))).body.error.code).toBe('DISCOUNT_INVALID');
    expect((await edit(sale)).body.error.code).toBe('NOTHING_CHANGED');
    expect((await owner.get('/pos/invoices/by-number/999999')).status).toBe(404);
    expect(await state()).toBe(was);
  });

  it('two admins saving at once: one wins, the other is told to reopen', async () => {
    const sale = await sell({ lines: [{ variantId: a, quantity: 1 }], payments: [cash('300')] });
    const before = await stock(a);
    const two = { lines: [{ itemId: sale.items[0].id, variantId: a, quantity: 2, unitPrice: '300' }], payments: [cash('600')] };
    const rs = await Promise.all([edit(sale, two), edit(sale, two)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await stock(a)).toBe(before - 1);
  });

  it('with a return on it only the customer and salesperson can change; a cancelled invoice cannot be edited', async () => {
    const sale = await sell({ lines: [{ variantId: a, quantity: 2 }], payments: [cash('600')] });
    const ret = await owner.post('/returns', { invoiceId: sale.id, lines: [{ salesItemId: sale.items[0].id, quantity: 1 }], reason: 'مقاس' }).set('X-Device-Id', deviceId).set('Idempotency-Key', randomUUID());
    expect(ret.status).toBe(201);
    expect((await edit(sale, { lines: [{ itemId: sale.items[0].id, variantId: a, quantity: 1, unitPrice: '300' }], payments: [cash('300')] })).body.error.code).toBe('INVOICE_HAS_RETURNS');
    const r = await edit(sale, { customer: { name: 'هدى' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ customerName: 'هدى', grandTotal: '600', paidTotal: '600' });

    const other = await sell({ lines: [{ variantId: b, quantity: 1 }], payments: [cash('120')] });
    expect((await owner.post(`/invoices/${other.id}/cancel`, { reason: 'غلط' }).set('X-Device-Id', deviceId)).status).toBe(200);
    expect((await edit(other, { customer: { name: 'س' } })).body.error.code).toBe('INVOICE_STATE');
    expect((await owner.get(`/pos/invoices/by-number/${other.number}`)).body.error.code).toBe('INVOICE_STATE');
  });

  it('an edited invoice is returned at its edited price and cost', async () => {
    const sale = await sell({ lines: [{ variantId: a, quantity: 1 }], payments: [cash('300')] });
    const r = await edit(sale, { lines: [{ itemId: sale.items[0].id, variantId: a, quantity: 3, unitPrice: '200' }], payments: [cash('600')] });
    expect(r.status).toBe(200);
    const ret = await owner.post('/returns', { invoiceId: sale.id, lines: [{ salesItemId: sale.items[0].id, quantity: 3 }], reason: 'رجوع' }).set('X-Device-Id', deviceId).set('Idempotency-Key', randomUUID());
    expect(ret.status, JSON.stringify(ret.body)).toBe(201);
    expect(ret.body).toMatchObject({ refundTotal: '600.00', cashRefund: '600.00' });
  });

  it('an invoice paid with a voucher: the voucher pays again up to its value and stays used', async () => {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
    const v = (await owner.post('/vouchers', { customer: { name: 'ندى' }, amount: '200', expiresAt: today })).body;
    const sale = await sell({ lines: [{ variantId: a, quantity: 1 }], payments: [cash('100')], voucherCode: v.code });
    const r = await edit(sale, { lines: [{ itemId: sale.items[0].id, variantId: a, quantity: 1, unitPrice: '150' }], payments: [] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ grandTotal: '150', voucherApplied: '150', payments: [] });
    expect((await owner.get(`/vouchers/code/${v.code}`)).body).toMatchObject({ status: 'USED', usedAmount: '150.00', forfeitedAmount: '50.00' });
  });

  it('admins only: a cashier and a branch manager are refused', async () => {
    const sale = await sell({ lines: [{ variantId: b, quantity: 1 }], payments: [cash('120')] });
    const roles = await prisma.role.findMany({ where: { key: { in: ['CASHIER', 'BRANCH_MANAGER', 'OWNER'] } }, include: { permissions: true } });
    expect(Object.fromEntries(roles.map((r) => [r.key, r.permissions.some((p) => p.permissionKey === 'sales.invoice.edit')]))).toEqual({ CASHIER: false, BRANCH_MANAGER: false, OWNER: true });
    const role = roles.find((r) => r.key === 'BRANCH_MANAGER')!;
    const made = await owner.post('/users', { username: 'manager1', displayName: 'مدير', password: 'Manager2026!', roleIds: [role.id], branchIds: [branchId] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const manager = new Client(app);
    await manager.login('manager1', 'Manager2026!');
    expect((await manager.get(`/pos/invoices/by-number/${sale.number}`)).status).toBe(403);
    expect((await edit(sale, { customer: { name: 'س' } }, manager)).status).toBe(403);
  });
});
