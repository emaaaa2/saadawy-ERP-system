import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, accountBalance } from '../src/finance/ledger';
import { PrismaService } from '../src/prisma/prisma.service';
import { VouchersService } from '../src/pos/vouchers.service';
import { Client, createTestApp, resetDatabase, setupOwner } from './app';

/**
 * Purchase vouchers (owner's spec, 2026-12-23): issued on a return instead of money or by the shop, shown at the till
 * for the customer but applied only when the cashier activates one, used once, unspent value forfeited, cancelled or
 * expired value leaves the books. Every step keeps the trial balance and the voucher liability exact.
 */
describe('purchase vouchers', () => {
  let app: INestApplication;
  let owner: Client;
  let prisma: PrismaService;
  let deviceId: string;
  const m: Record<string, string> = {};
  let variant: string;
  const PHONE = '01012345678';

  const sell = (body: object) => owner.post('/pos/invoices', body).set('X-Device-Id', deviceId).set('Idempotency-Key', randomUUID());
  const ret = (body: object) => owner.post('/returns', body).set('X-Device-Id', deviceId).set('Idempotency-Key', randomUUID());
  const cash = (amount: string) => ({ methodId: m.CASH!, amount });
  const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
  const plusDays = (n: number) => new Date(Date.parse(`${today()}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  const owed = async () => -Number(await accountBalance(prisma, ACCOUNTS.PURCHASE_VOUCHERS)); // a liability: credit balance
  const activeTotal = async () => Number((await prisma.purchaseVoucher.aggregate({ where: { status: 'ACTIVE' }, _sum: { amount: true } }))._sum.amount ?? 0);

  async function expectBooks() {
    const [tb] = await prisma.$queryRaw<{ d: string; c: string }[]>`SELECT SUM(debit)::text d, SUM(credit)::text c FROM journal_lines`;
    expect(tb!.d).toBe(tb!.c);
    // What the shop owes on vouchers is exactly the value of the ones still active.
    expect(await owed()).toBeCloseTo(await activeTotal(), 2);
    for (const b of await prisma.financialAccount.findMany({ include: { ledgerAccount: true } })) {
      expect(Number(await accountBalance(prisma, b.ledgerAccount.code)), b.name).toBeCloseTo(Number(b.balance), 2);
    }
  }

  beforeAll(async () => {
    await resetDatabase();
    app = await createTestApp();
    prisma = app.get(PrismaService);
    owner = (await setupOwner(app)).client;
    for (const pm of (await owner.get('/pos/payment-methods')).body) m[pm.kind] = pm.id;
    const p = await owner.post('/products', { nameAr: 'بارفان', purchaseCost: '100', salePrice: '300', variants: [{ openingStock: [{ quantity: 50 }] }] });
    variant = p.body.variants[0].id;
    deviceId = (await owner.post('/devices', { code: 'C1', name: 'كاشير 1' })).body.id;
    await owner.post('/shifts/open', { countedCash: '0' }).set('X-Device-Id', deviceId);
  });
  afterAll(async () => {
    await app?.close();
  });

  let returnVoucher: { code: string; id: string };

  it('a return can be refunded as a voucher: no money leaves the box, the voucher shows on the vouchers page', async () => {
    const sale = await sell({ lines: [{ variantId: variant, quantity: 2 }], customer: { name: 'منى', phone: PHONE }, payments: [cash('600')] });
    expect(sale.status, JSON.stringify(sale.body)).toBe(201);
    const shift = await prisma.shift.findFirstOrThrow({ where: { deviceId } });
    const boxBefore = (await prisma.financialAccount.findUniqueOrThrow({ where: { id: shift.cashAccountId } })).balance.toFixed(2);

    const r = await ret({ invoiceId: sale.body.id, lines: [{ salesItemId: sale.body.items[0].id, quantity: 1 }], reason: 'مقاس غلط', refundVoucher: { expiresAt: plusDays(30) } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ refundTotal: '300.00', cashRefund: '0.00', voucherRefund: '300.00' });
    expect(r.body.voucherCode).toMatch(/^SV-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect((await prisma.financialAccount.findUniqueOrThrow({ where: { id: shift.cashAccountId } })).balance.toFixed(2)).toBe(boxBefore);

    const list = await owner.get('/vouchers').query({ q: PHONE });
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0]).toMatchObject({ code: r.body.voucherCode, status: 'ACTIVE', source: 'RETURN', amount: '300.00', customerName: 'منى', customerPhone: '2' + PHONE, expiresAt: plusDays(30) });
    returnVoucher = list.body.items[0];
    expect(await owed()).toBeCloseTo(300, 2);
    const audit = await prisma.auditLog.findFirst({ where: { action: 'voucher.issue', entityId: returnVoucher.id } });
    expect(audit).not.toBeNull();
    await expectBooks();
  });

  it('the till shows the customer their vouchers, but nothing is applied unless the cashier activates one', async () => {
    const avail = await owner.get('/vouchers/available').query({ phone: PHONE });
    expect(avail.body.map((v: { code: string }) => v.code)).toEqual([returnVoucher.code]);
    // A sale for the same customer without the code: paid in full in cash, the voucher stays active.
    const s = await sell({ lines: [{ variantId: variant, quantity: 1 }], customer: { phone: PHONE }, payments: [cash('300')] });
    expect(s.status).toBe(201);
    expect(s.body.voucherApplied).toBe('0');
    expect((await owner.get(`/vouchers/code/${returnVoucher.code}`)).body).toMatchObject({ status: 'ACTIVE', usable: true });
  });

  it('used once on an invoice bigger than the voucher: the customer pays the rest', async () => {
    const short = await sell({ lines: [{ variantId: variant, quantity: 2 }], payments: [cash('200')], voucherCode: returnVoucher.code });
    expect(short.status).toBe(422);
    expect(short.body.error.code).toBe('UNDERPAID');
    expect((await owner.get(`/vouchers/code/${returnVoucher.code}`)).body.status).toBe('ACTIVE'); // nothing happened

    const s = await sell({ lines: [{ variantId: variant, quantity: 2 }], payments: [cash('300')], voucherCode: returnVoucher.code.toLowerCase().replace(/-/g, '') });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    expect(s.body).toMatchObject({ grandTotal: '600', voucherApplied: '300', paidTotal: '300', changeDue: '0' });
    expect(s.body.voucher.code).toBe(returnVoucher.code);
    const v = (await owner.get(`/vouchers/code/${returnVoucher.code}`)).body;
    expect(v).toMatchObject({ status: 'USED', usable: false, usedAmount: '300.00', forfeitedAmount: '0.00' });
    expect(v.usedOn.number).toBe(s.body.number);

    const again = await sell({ lines: [{ variantId: variant, quantity: 1 }], payments: [], voucherCode: returnVoucher.code });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('VOUCHER_USED');
    expect(await prisma.auditLog.count({ where: { action: 'voucher.use', entityId: returnVoucher.id } })).toBe(1);
    await expectBooks();
  });

  it('a voucher bigger than the invoice: no payment needed, the rest is forfeited (never kept, never paid out)', async () => {
    const issued = await owner.post('/vouchers', { customer: { name: 'سارة', phone: '01098765432' }, amount: '500', expiresAt: plusDays(10), notes: 'تعويض' });
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    expect(issued.body).toMatchObject({ source: 'MANUAL', status: 'ACTIVE', amount: '500.00' });
    const giftsBefore = Number(await accountBalance(prisma, ACCOUNTS.VOUCHER_GIFTS));
    expect(giftsBefore).toBeCloseTo(500, 2);

    const s = await sell({ lines: [{ variantId: variant, quantity: 1 }], payments: [], voucherCode: issued.body.code });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    expect(s.body).toMatchObject({ grandTotal: '300', voucherApplied: '300', paidTotal: '0' });
    const v = (await owner.get(`/vouchers/code/${issued.body.code}`)).body;
    expect(v).toMatchObject({ status: 'USED', usedAmount: '300.00', forfeitedAmount: '200.00' });
    // The gift costs the shop only what was actually spent.
    expect(Number(await accountBalance(prisma, ACCOUNTS.VOUCHER_GIFTS))).toBeCloseTo(300, 2);
    await expectBooks();

    // Returning goods a voucher paid for gives a voucher back, never cash.
    const r = await ret({ invoiceId: s.body.id, lines: [{ salesItemId: s.body.items[0].id, quantity: 1 }], reason: 'غير مناسب' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ cashRefund: '0.00', voucherRefund: '300.00' });
    const back = (await owner.get(`/vouchers/code/${r.body.voucherCode}`)).body;
    expect(back).toMatchObject({ status: 'ACTIVE', amount: '300.00', expiresAt: plusDays(10), customerName: 'سارة' });
    await expectBooks();
  });

  it('two tills using the same voucher at the same moment: only one wins', async () => {
    const issued = (await owner.post('/vouchers', { customer: { name: 'هدى' }, amount: '100', expiresAt: today() })).body;
    const d2 = (await owner.post('/devices', { code: 'C2', name: 'كاشير 2' })).body.id;
    const cashier = new Client(app);
    const roles = (await owner.get('/roles')).body as { id: string; key: string }[];
    const branches = await owner.get('/branches');
    await owner.post('/users', { username: 'cash2', displayName: 'cash2', password: 'Temp1234pass', roleIds: [roles.find((r) => r.key === 'CASHIER')!.id], branchIds: [branches.body[0].id] });
    await cashier.login('cash2', 'Temp1234pass');
    await cashier.post('/auth/change-password', { currentPassword: 'Temp1234pass', newPassword: 'Final5678pass' });
    await cashier.post('/shifts/open', { countedCash: '0' }).set('X-Device-Id', d2);
    const body = { lines: [{ variantId: variant, quantity: 1 }], payments: [cash('200')], voucherCode: issued.code };
    const [a, b] = await Promise.all([
      sell(body),
      cashier.post('/pos/invoices', body).set('X-Device-Id', d2).set('Idempotency-Key', randomUUID()),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(await prisma.salesInvoice.count({ where: { voucherId: issued.id } })).toBe(1);
    await expectBooks();
  });

  it('a cashier cannot issue or cancel vouchers; a manager cancels one with a reason', async () => {
    const cashier = new Client(app);
    await cashier.login('cash2', 'Final5678pass');
    expect((await cashier.post('/vouchers', { customer: { name: 'x y' }, amount: '50', expiresAt: today() })).status).toBe(403);
    const issued = (await owner.post('/vouchers', { customer: { name: 'ريم' }, amount: '150', expiresAt: plusDays(5) })).body;
    expect((await cashier.post(`/vouchers/${issued.id}/cancel`, { reason: 'غلط' })).status).toBe(403);
    expect((await owner.post(`/vouchers/${issued.id}/cancel`, {})).status).toBe(422);
    const c = await owner.post(`/vouchers/${issued.id}/cancel`, { reason: 'اتعملت بالغلط' });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect(c.body).toMatchObject({ status: 'CANCELLED', closeReason: 'اتعملت بالغلط' });
    expect((await owner.post(`/vouchers/${issued.id}/cancel`, { reason: 'تاني' })).status).toBe(409);
    const use = await sell({ lines: [{ variantId: variant, quantity: 1 }], payments: [cash('300')], voucherCode: issued.code });
    expect(use.body.error.code).toBe('VOUCHER_CANCELLED');
    expect(await prisma.auditLog.count({ where: { action: 'voucher.cancel', entityId: issued.id } })).toBe(1);
    await expectBooks();
  });

  it('expires after its last day: cannot be used, and leaves the books', async () => {
    const issued = (await owner.post('/vouchers', { customer: { name: 'نهى' }, amount: '80', expiresAt: today() })).body;
    expect((await owner.post('/vouchers', { customer: { name: 'نهى' }, amount: '80', expiresAt: plusDays(-1) })).status).toBe(422);
    // Move the last day into the past (as if days went by), then run the daily sweep.
    await prisma.purchaseVoucher.update({ where: { id: issued.id }, data: { expiresAt: new Date(`${plusDays(-1)}T00:00:00Z`) } });
    const use = await sell({ lines: [{ variantId: variant, quantity: 1 }], payments: [cash('300')], voucherCode: issued.code });
    expect(use.status).toBe(409);
    expect(use.body.error.code).toBe('VOUCHER_EXPIRED');
    expect(await app.get(VouchersService).expireDue()).toBeGreaterThanOrEqual(1);
    expect((await owner.get(`/vouchers/code/${issued.code}`)).body.status).toBe('EXPIRED');
    const byStatus = (await owner.get('/vouchers')).body.byStatus as { status: string }[];
    expect(byStatus.map((s) => s.status).sort()).toEqual(['ACTIVE', 'CANCELLED', 'EXPIRED', 'USED']);
    await expectBooks();
  });
});
