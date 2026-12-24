import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS, accountBalance } from '../src/finance/ledger';
import { PrismaService } from '../src/prisma/prisma.service';
import { Client, createTestApp, resetDatabase, setupOwner } from './app';

/**
 * Phase 11 — treasury accounts, vouchers (transfer / deposit / withdrawal), expenses with approval and receipts,
 * chart of accounts, protected manual entries and reversal, trial balance and income statement.
 */
describe('treasury & accounting', () => {
  let app: INestApplication;
  let owner: Client;
  let prisma: PrismaService;
  const acc: Record<string, string> = {};
  const exp: Record<string, string> = {};

  const balanceOf = async (id: string) => (await prisma.financialAccount.findUniqueOrThrow({ where: { id } })).balance.toFixed(2);

  async function expectBooksReconcile() {
    for (const b of await prisma.financialAccount.findMany({ include: { ledgerAccount: true } })) {
      expect(Number(await accountBalance(prisma, b.ledgerAccount.code)), b.name).toBeCloseTo(Number(b.balance), 2);
    }
    const tb = await owner.get('/ledger/trial-balance');
    expect(tb.body.balanced).toBe(true);
  }

  async function makeUser(username: string, permissions: string[]) {
    const role = await owner.post('/roles', { nameAr: username, nameEn: username, permissions });
    const branches = await owner.get('/branches');
    await owner.post('/users', { username, displayName: username, password: 'Temp1234pass', roleIds: [role.body.id], branchIds: [branches.body[0].id] });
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
  });
  afterAll(async () => {
    await app?.close();
  });

  describe('accounts & vouchers', () => {
    it('lists the main cash box and the payment accounts; creates a bank account with its own ledger account', async () => {
      const list = (await owner.get('/treasury/accounts')).body as { id: string; type: string; isDefault: boolean; ledgerCode: string }[];
      acc.main = list.find((a) => a.type === 'CASH_BOX' && a.isDefault)!.id;
      expect(list.map((a) => a.type).sort()).toEqual(['CARD_CLEARING', 'CARD_CLEARING', 'CARD_CLEARING', 'CASH_BOX', 'E_WALLET', 'INSTAPAY']);
      expect(list.filter((a) => a.type === 'CARD_CLEARING').map((a) => (a as unknown as { name: string }).name).sort()).toEqual(['حساب Paymob (مدفوعات الموقع)', 'حساب ماكينة باي موب', 'حساب ماكينة فوري']);
      const bank = await owner.post('/treasury/accounts', { name: 'البنك الأهلي', type: 'BANK' });
      expect(bank.status, JSON.stringify(bank.body)).toBe(201);
      acc.bank = bank.body.id;
      const codes = ((await owner.get('/treasury/accounts')).body as { ledgerCode: string }[]).map((a) => a.ledgerCode);
      expect(new Set(codes).size).toBe(codes.length);
    });

    it('deposits capital and other income into the cash box with numbered vouchers', async () => {
      const cap = await owner.post('/treasury/vouchers', { type: 'DEPOSIT', purpose: 'CAPITAL', toAccountId: acc.main, amount: '10000', description: 'رأس مال' });
      expect(cap.status, JSON.stringify(cap.body)).toBe(201);
      expect(cap.body.number).toBe('DEP-01-000001');
      const other = await owner.post('/treasury/vouchers', { type: 'DEPOSIT', purpose: 'OTHER_INCOME', toAccountId: acc.main, amount: '500', description: 'بيع كراتين' });
      expect(other.status).toBe(201);
      expect(await balanceOf(acc.main)).toBe('10500.00');
      expect(String(await accountBalance(prisma, ACCOUNTS.OTHER_INCOME))).toBe('-500');
      await expectBooksReconcile();
    });

    it('a transfer moves money between boxes and is never revenue or expense', async () => {
      const before = (await owner.get('/ledger/income-statement')).body.netProfit;
      const t = await owner.post('/treasury/vouchers', { type: 'TRANSFER', fromAccountId: acc.main, toAccountId: acc.bank, amount: '3000', description: 'إيداع بالبنك' });
      expect(t.status, JSON.stringify(t.body)).toBe(201);
      expect(t.body.number).toBe('TRF-01-000001');
      expect(await balanceOf(acc.main)).toBe('7500.00');
      expect(await balanceOf(acc.bank)).toBe('3000.00');
      expect((await owner.get('/ledger/income-statement')).body.netProfit).toBe(before);
      const legs = await prisma.financialTransaction.findMany({ where: { refId: t.body.id } });
      expect(legs.map((l) => l.type).sort()).toEqual(['TRANSFER_IN', 'TRANSFER_OUT']);
      expect(legs.every((l) => l.transferPairId === t.body.id)).toBe(true);
      await expectBooksReconcile();
    });

    it('refuses transfers above the balance or to the same account, changing nothing', async () => {
      const big = await owner.post('/treasury/vouchers', { type: 'TRANSFER', fromAccountId: acc.bank, toAccountId: acc.main, amount: '3000.01', description: 'كثير' });
      expect(big.status).toBe(409);
      expect(big.body.error.code).toBe('INSUFFICIENT_FUNDS');
      expect(await balanceOf(acc.bank)).toBe('3000.00');
      const same = await owner.post('/treasury/vouchers', { type: 'TRANSFER', fromAccountId: acc.main, toAccountId: acc.main, amount: '1', description: 'نفس الحساب' });
      expect(same.status).toBe(422);
    });

    it('owner withdrawal reduces cash against owner drawings', async () => {
      const w = await owner.post('/treasury/vouchers', { type: 'WITHDRAWAL', purpose: 'OWNER_DRAWINGS', fromAccountId: acc.main, amount: '1000', description: 'سحب شخصي' });
      expect(w.status, JSON.stringify(w.body)).toBe(201);
      expect(w.body.number).toBe('WDR-01-000001');
      expect(String(await accountBalance(prisma, ACCOUNTS.OWNER_DRAWINGS))).toBe('1000');
      expect(await balanceOf(acc.main)).toBe('6500.00');
    });

    it('account statement shows in/out and running balance, with an opening balance for a period', async () => {
      const st = await owner.get(`/treasury/accounts/${acc.main}/statement`);
      expect(st.body.inflow).toBe('10500.00');
      expect(st.body.outflow).toBe('4000.00');
      expect(st.body.items[0].balanceAfter).toBe('6500.00');
      const vouchers = await owner.get('/treasury/vouchers');
      expect(vouchers.body.total).toBe(4);
      expect(vouchers.body.items.find((v: { type: string }) => v.type === 'TRANSFER').toName).toBe('البنك الأهلي');
    });

    it('deposits and withdrawals on the e-wallet record who took the money, and the list filters by box type', async () => {
      const wallet = ((await owner.get('/treasury/accounts')).body as { id: string; type: string }[]).find((a) => a.type === 'E_WALLET')!.id;
      const dep = await owner.post('/treasury/vouchers', { type: 'DEPOSIT', purpose: 'CAPITAL', toAccountId: wallet, amount: '800', description: 'شحن المحفظة', personName: 'أ. أحمد' });
      expect(dep.status, JSON.stringify(dep.body)).toBe(201);
      const wd = await owner.post('/treasury/vouchers', { type: 'WITHDRAWAL', purpose: 'OWNER_DRAWINGS', fromAccountId: wallet, amount: '300', description: 'سحب من المحفظة', personName: 'أ. أحمد' });
      expect(wd.status, JSON.stringify(wd.body)).toBe(201);
      expect(await balanceOf(wallet)).toBe('500.00');
      const list = await owner.get('/treasury/vouchers?type=DEPOSIT,WITHDRAWAL&accountType=E_WALLET');
      expect(list.body.total).toBe(2);
      expect(list.body.items.map((v: { personName: string }) => v.personName)).toEqual(['أ. أحمد', 'أ. أحمد']);
      expect(list.body.items[0].fromType).toBe('E_WALLET');
      expect(list.body.totals).toMatchObject({ deposits: '800.00', withdrawals: '300.00' });
      const cash = await owner.get('/treasury/vouchers?type=DEPOSIT,WITHDRAWAL&accountType=CASH_BOX');
      expect(cash.body.total).toBe(3);
      expect((await owner.get('/treasury/vouchers?from=2000-01-01&to=2000-01-02')).body.total).toBe(0);
      await expectBooksReconcile();
    });

    it('one vault page: every box with its figures for the days, all movements filterable by box, type and movement kind', async () => {
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
      const all = await owner.get('/treasury/overview');
      expect(all.status, JSON.stringify(all.body)).toBe(200);
      expect(all.body.from).toBe(today);
      const wallet = (all.body.accounts as { id: string; type: string; opening: string; inflow: string; outflow: string; closing: string; balance: string }[]).find((a) => a.type === 'E_WALLET')!;
      // Everything happened today: nothing before, 800 in, 300 out, ends where the live balance is.
      expect(wallet).toMatchObject({ opening: '0.00', inflow: '800.00', outflow: '300.00', closing: '500.00', balance: '500.00' });
      for (const a of all.body.accounts) expect(Number(a.closing)).toBeCloseTo(Number(a.balance), 2);
      // Movements of one box, and of one kind.
      const w = await owner.get(`/treasury/overview?accountId=${wallet.id}`);
      expect(w.body.total).toBe(2);
      expect(w.body.totals).toMatchObject({ inflow: '800.00', outflow: '300.00', net: '500.00' });
      expect(w.body.items.every((i: { accountName: string }) => i.accountName === w.body.items[0].accountName)).toBe(true);
      const deps = await owner.get('/treasury/overview?accountType=E_WALLET&txnType=DEPOSIT');
      expect(deps.body.items.map((i: { type: string }) => i.type)).toEqual(['DEPOSIT']);
      // A day with nothing: balances carried as opening = closing, no movements.
      const old = await owner.get('/treasury/overview?from=2000-01-01&to=2000-01-01');
      expect(old.body.total).toBe(0);
      expect(old.body.accounts.every((a: { inflow: string; outflow: string }) => a.inflow === '0.00' && a.outflow === '0.00')).toBe(true);
      expect((await owner.get('/treasury/overview?from=2026-13-40')).status).toBe(422);
    });

    it('cannot deactivate an account that still holds money; vouchers are immutable', async () => {
      expect((await owner.patch(`/treasury/accounts/${acc.bank}`, { status: 'INACTIVE' })).body.error.code).toBe('ACCOUNT_HAS_BALANCE');
      await expect(prisma.$executeRawUnsafe(`UPDATE cash_vouchers SET amount = 1`)).rejects.toThrow(/append-only/);
    });
  });

  describe('expenses', () => {
    let clerk: Client;
    it('default categories exist, each with its own expense account', async () => {
      const cats = (await owner.get('/expense-categories')).body as { id: string; nameAr: string; ledgerAccount: { code: string } }[];
      expect(cats.length).toBe(8);
      expect(cats.every((c) => c.ledgerAccount.code.startsWith('53'))).toBe(true);
      exp.rent = cats.find((c) => c.nameAr === 'الإيجار')!.id;
      exp.power = cats.find((c) => c.nameAr === 'الكهرباء')!.id;
      const newCat = await owner.post('/expense-categories', { nameAr: 'نظافة' });
      expect(newCat.status).toBe(201);
    });

    it('a recorded expense moves no money until it is approved', async () => {
      clerk = await makeUser('clerk', ['finance.expenses.create']);
      const e = await clerk.post('/expenses', { categoryId: exp.rent, accountId: acc.main, amount: '2000', expenseDate: '2026-12-01', description: 'إيجار ديسمبر' });
      expect(e.status, JSON.stringify(e.body)).toBe(201);
      expect(e.body.number).toBe('EXP-01-000001');
      expect(e.body.approval).toBe('PENDING');
      expect(await balanceOf(acc.main)).toBe('6500.00');
      expect((await clerk.post(`/expenses/${e.body.id}/approve`)).status).toBe(403);
      expect((await clerk.post('/expenses', { categoryId: exp.rent, accountId: acc.main, amount: '1', expenseDate: '2026-12-01', description: 'تجربة', approveNow: true })).status).toBe(403);
      const ok = await owner.post(`/expenses/${e.body.id}/approve`);
      expect(ok.body.approval).toBe('APPROVED');
      expect(ok.body.approvedByName).toBe('المالك');
      expect(await balanceOf(acc.main)).toBe('4500.00');
      expect((await owner.post(`/expenses/${e.body.id}/approve`)).status).toBe(409);
      exp.approved = e.body.id;
      await expectBooksReconcile();
    });

    it('rejection keeps the cash; an expense larger than the box cannot be approved', async () => {
      const r = await clerk.post('/expenses', { categoryId: exp.power, accountId: acc.main, amount: '300', expenseDate: '2026-12-02', description: 'فاتورة كهرباء' });
      const rej = await owner.post(`/expenses/${r.body.id}/reject`, { reason: 'الفاتورة غير صحيحة' });
      expect(rej.body.approval).toBe('REJECTED');
      const big = await clerk.post('/expenses', { categoryId: exp.power, accountId: acc.main, amount: '99999', expenseDate: '2026-12-02', description: 'كبير جدًا' });
      const fail = await owner.post(`/expenses/${big.body.id}/approve`);
      expect(fail.status).toBe(409);
      expect(fail.body.error.code).toBe('INSUFFICIENT_FUNDS');
      expect((await owner.get(`/expenses/${big.body.id}`)).body.approval).toBe('PENDING');
      const now = await owner.post('/expenses', { categoryId: exp.power, accountId: acc.main, amount: '250', expenseDate: '2026-12-02', description: 'كهرباء مدفوعة', approveNow: true });
      expect(now.body.approval).toBe('APPROVED');
      const list = await owner.get('/expenses');
      expect(list.body.totals).toMatchObject({ approved: '2250.00', pending: '99999.00', rejected: '300.00' });
      const clerkList = await clerk.get('/expenses');
      expect(clerkList.body.items.every((i: { createdByName: string }) => i.createdByName === 'clerk')).toBe(true);
      await expectBooksReconcile();
    });

    it('accepts a receipt photo or PDF only, visible to finance users only', async () => {
      const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
      const up = await owner.agent.post(`/api/v1/expenses/${exp.approved}/attachment`).set('X-CSRF-Token', owner.csrf).attach('file', pdf, 'r.pdf');
      expect(up.status, JSON.stringify(up.body)).toBe(200);
      expect(up.body.attachmentPath).toMatch(/^expenses\/.+\.pdf$/);
      const bad = await owner.agent.post(`/api/v1/expenses/${exp.approved}/attachment`).set('X-CSRF-Token', owner.csrf).attach('file', Buffer.from('hello'), 'x.pdf');
      expect(bad.status).toBe(422);
      expect((await owner.get(`/files/${up.body.attachmentPath}`)).headers['content-type']).toBe('application/pdf');
      const outsider = await makeUser('stock2', ['inventory.view']);
      expect((await outsider.get(`/files/${up.body.attachmentPath}`)).status).toBe(404);
    });
  });

  describe('ledger', () => {
    let rentAccount: string;
    it('shows the chart of accounts with rolled-up balances', async () => {
      const chart = (await owner.get('/ledger/accounts')).body as { id: string; code: string; balance: string; isGroup: boolean; isCash: boolean }[];
      const opex = chart.find((a) => a.code === ACCOUNTS.OPERATING_EXPENSES)!;
      expect(opex.isGroup).toBe(true);
      expect(opex.balance).toBe('2250.00');
      rentAccount = chart.find((a) => a.code === '5301')!.id;
      expect(chart.find((a) => a.code === ACCOUNTS.CASH_AND_BANKS)!.balance).toBe(((await prisma.financialAccount.aggregate({ _sum: { balance: true } }))._sum.balance ?? 0).toString() + '.00');
    });

    it('manual entries cannot touch cash, stock or group accounts, and must balance', async () => {
      const chart = (await owner.get('/ledger/accounts')).body as { id: string; code: string; isCash: boolean }[];
      const cash = chart.find((a) => a.isCash)!.id;
      const inventory = chart.find((a) => a.code === ACCOUNTS.INVENTORY)!.id;
      const opening = chart.find((a) => a.code === ACCOUNTS.OPENING_BALANCES)!.id;
      const group = chart.find((a) => a.code === ACCOUNTS.OPERATING_EXPENSES)!.id;
      const e = (lines: object[]) => owner.post('/ledger/entries', { date: '2026-12-02', memo: 'تصحيح تجريبي', lines });
      expect((await e([{ ledgerAccountId: cash, debit: '10' }, { ledgerAccountId: opening, credit: '10' }])).body.error.code).toBe('PROTECTED_ACCOUNT');
      expect((await e([{ ledgerAccountId: inventory, debit: '10' }, { ledgerAccountId: opening, credit: '10' }])).body.error.code).toBe('PROTECTED_ACCOUNT');
      expect((await e([{ ledgerAccountId: group, debit: '10' }, { ledgerAccountId: opening, credit: '10' }])).body.error.code).toBe('GROUP_ACCOUNT');
      expect((await e([{ ledgerAccountId: rentAccount, debit: '10' }, { ledgerAccountId: opening, credit: '9' }])).body.error.code).toBe('UNBALANCED_ENTRY');
      // Cash & bank sub-accounts come only from the treasury (each with its financial account).
      const cashGroup = chart.find((a) => a.code === ACCOUNTS.CASH_AND_BANKS)!.id;
      expect((await owner.post('/ledger/accounts', { parentId: cashGroup, nameAr: 'حساب نقدي بلا خزنة' })).body.error.code).toBe('PROTECTED_ACCOUNT');
    });

    it('a valid manual entry is posted and can be reversed exactly once; system entries cannot be reversed by hand', async () => {
      const chart = (await owner.get('/ledger/accounts')).body as { id: string; code: string }[];
      const opening = chart.find((a) => a.code === ACCOUNTS.OPENING_BALANCES)!.id;
      const m = await owner.post('/ledger/entries', { date: '2026-12-02', memo: 'إيجار مستحق عن نوفمبر', lines: [{ ledgerAccountId: rentAccount, debit: '400' }, { ledgerAccountId: opening, credit: '400' }] });
      expect(m.status, JSON.stringify(m.body)).toBe(201);
      const r = await owner.post(`/ledger/entries/${m.body.id}/reverse`, { reason: 'قيد خاطئ' });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect((await owner.post(`/ledger/entries/${m.body.id}/reverse`, { reason: 'مرة ثانية' })).body.error.code).toBe('ALREADY_REVERSED');
      const sys = await prisma.journalEntry.findFirstOrThrow({ where: { refType: 'EXPENSE' } });
      expect((await owner.post(`/ledger/entries/${sys.id}/reverse`, { reason: 'محاولة' })).body.error.code).toBe('NOT_MANUAL');
      const entries = await owner.get(`/ledger/entries?accountId=${rentAccount}`);
      expect(entries.body.total).toBe(3); // approved rent expense + manual + reversal
    });

    it('trial balance and income statement add up', async () => {
      const tb = (await owner.get('/ledger/trial-balance')).body;
      expect(tb.balanced).toBe(true);
      expect(tb.totals.closingDebit).toBe(tb.totals.closingCredit);
      const is = (await owner.get('/ledger/income-statement')).body;
      expect(is.otherIncome.find((o: { code: string }) => o.code === ACCOUNTS.OTHER_INCOME).value).toBe('500.00');
      expect(is.totalExpenses).toBe('2250.00');
      expect(is.netProfit).toBe('-1750.00');
      const period = (await owner.get('/ledger/income-statement?from=2026-12-02&to=2026-12-02')).body;
      expect(period.totalExpenses).toBe('250.00');
    });

    it('accounting screens need their permissions; everything is audited', async () => {
      const c = await makeUser('cash1', ['sales.invoice.create']);
      expect((await c.get('/treasury/accounts')).status).toBe(403);
      expect((await c.get('/ledger/trial-balance')).status).toBe(403);
      const logs = await owner.get('/audit-logs?pageSize=200');
      const actions = new Set(logs.body.items.map((i: { action: string }) => i.action));
      for (const a of ['finance.deposit', 'finance.transfer', 'finance.withdrawal', 'expense.create', 'expense.approve', 'expense.reject', 'journal.manual', 'journal.reverse', 'financial_account.create']) {
        expect(actions.has(a), a).toBe(true);
      }
      expect((await owner.get('/audit-logs/verify')).body.brokenAtId).toBeNull();
    });
  });
});
