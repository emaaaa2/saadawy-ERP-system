import { HttpStatus } from '@nestjs/common';
import { LedgerAccountType, Prisma, PrismaClient } from '@prisma/client';
import { money, sum } from '@saadawy/shared';
import { AppError } from '../common/errors';
import { nextSequence } from '../common/sequences';

type Tx = Prisma.TransactionClient;

/**
 * System chart of accounts (decision D12). Codes are stable identifiers used by posting rules;
 * names can be edited later, and owners can add sub-accounts under any parent.
 */
export const ACCOUNTS = {
  ASSETS: '1000',
  CASH_AND_BANKS: '1100',
  INVENTORY: '1200',
  GOODS_WITH_CARRIERS: '1210',
  RECEIVABLES: '1300',
  CARRIER_RECEIVABLES: '1310',
  EMPLOYEE_ADVANCES: '1320',
  LIABILITIES: '2000',
  SUPPLIERS: '2100',
  SALARIES_PAYABLE: '2200',
  EXCHANGE_CLEARING: '2300',
  CUSTOMER_DEPOSITS: '2400',
  PURCHASE_VOUCHERS: '2500',
  EQUITY: '3000',
  OPENING_BALANCES: '3100',
  OWNER_DRAWINGS: '3200',
  REVENUE: '4000',
  SALES: '4100',
  SALES_RETURNS: '4110',
  SHIPPING_REVENUE: '4200',
  STOCK_GAINS: '4300',
  SHIFT_OVERAGE: '4400',
  OTHER_INCOME: '4500',
  EXPENSES: '5000',
  COGS: '5100',
  PURCHASE_PRICE_VARIANCE: '5110',
  INVENTORY_LOSSES: '5200',
  OPERATING_EXPENSES: '5300',
  SALARIES: '5400',
  SHIPPING_FEES: '5500',
  SHIFT_SHORTAGE: '5600',
  VOUCHER_GIFTS: '5700',
} as const;

const CHART: { code: string; parent?: string; type: LedgerAccountType; ar: string; en: string }[] = [
  { code: ACCOUNTS.ASSETS, type: 'ASSET', ar: 'الأصول', en: 'Assets' },
  { code: ACCOUNTS.CASH_AND_BANKS, parent: ACCOUNTS.ASSETS, type: 'ASSET', ar: 'النقدية والبنوك', en: 'Cash & banks' },
  { code: ACCOUNTS.INVENTORY, parent: ACCOUNTS.ASSETS, type: 'ASSET', ar: 'المخزون', en: 'Inventory' },
  { code: ACCOUNTS.GOODS_WITH_CARRIERS, parent: ACCOUNTS.ASSETS, type: 'ASSET', ar: 'بضاعة لدى شركات الشحن', en: 'Goods with carriers' },
  { code: ACCOUNTS.RECEIVABLES, parent: ACCOUNTS.ASSETS, type: 'ASSET', ar: 'المستحقات', en: 'Receivables' },
  { code: ACCOUNTS.CARRIER_RECEIVABLES, parent: ACCOUNTS.RECEIVABLES, type: 'ASSET', ar: 'مستحقات شركات الشحن', en: 'Carrier receivables' },
  { code: ACCOUNTS.EMPLOYEE_ADVANCES, parent: ACCOUNTS.RECEIVABLES, type: 'ASSET', ar: 'سلف الموظفين', en: 'Employee advances' },
  { code: ACCOUNTS.LIABILITIES, type: 'LIABILITY', ar: 'الخصوم', en: 'Liabilities' },
  { code: ACCOUNTS.SUPPLIERS, parent: ACCOUNTS.LIABILITIES, type: 'LIABILITY', ar: 'الموردون', en: 'Suppliers' },
  { code: ACCOUNTS.SALARIES_PAYABLE, parent: ACCOUNTS.LIABILITIES, type: 'LIABILITY', ar: 'مرتبات مستحقة', en: 'Salaries payable' },
  { code: ACCOUNTS.EXCHANGE_CLEARING, parent: ACCOUNTS.LIABILITIES, type: 'LIABILITY', ar: 'تسويات الاستبدال', en: 'Exchange clearing' },
  { code: ACCOUNTS.CUSTOMER_DEPOSITS, parent: ACCOUNTS.LIABILITIES, type: 'LIABILITY', ar: 'مدفوعات مقدمة من العملاء', en: 'Customer deposits' },
  { code: ACCOUNTS.PURCHASE_VOUCHERS, parent: ACCOUNTS.LIABILITIES, type: 'LIABILITY', ar: 'قسائم شراء للعملاء', en: 'Customer purchase vouchers' },
  { code: ACCOUNTS.EQUITY, type: 'EQUITY', ar: 'حقوق الملكية', en: 'Equity' },
  { code: ACCOUNTS.OPENING_BALANCES, parent: ACCOUNTS.EQUITY, type: 'EQUITY', ar: 'رأس المال والأرصدة الافتتاحية', en: 'Capital & opening balances' },
  { code: ACCOUNTS.OWNER_DRAWINGS, parent: ACCOUNTS.EQUITY, type: 'EQUITY', ar: 'مسحوبات المالك', en: 'Owner drawings' },
  { code: ACCOUNTS.REVENUE, type: 'REVENUE', ar: 'الإيرادات', en: 'Revenue' },
  { code: ACCOUNTS.SALES, parent: ACCOUNTS.REVENUE, type: 'REVENUE', ar: 'المبيعات', en: 'Sales' },
  { code: ACCOUNTS.SALES_RETURNS, parent: ACCOUNTS.REVENUE, type: 'REVENUE', ar: 'مردودات المبيعات', en: 'Sales returns' },
  { code: ACCOUNTS.SHIPPING_REVENUE, parent: ACCOUNTS.REVENUE, type: 'REVENUE', ar: 'إيراد الشحن', en: 'Shipping revenue' },
  { code: ACCOUNTS.STOCK_GAINS, parent: ACCOUNTS.REVENUE, type: 'REVENUE', ar: 'أرباح فروق الجرد', en: 'Stocktake gains' },
  { code: ACCOUNTS.SHIFT_OVERAGE, parent: ACCOUNTS.REVENUE, type: 'REVENUE', ar: 'زيادة الورديات', en: 'Shift overage' },
  { code: ACCOUNTS.OTHER_INCOME, parent: ACCOUNTS.REVENUE, type: 'REVENUE', ar: 'إيرادات أخرى', en: 'Other income' },
  { code: ACCOUNTS.EXPENSES, type: 'EXPENSE', ar: 'المصروفات', en: 'Expenses' },
  { code: ACCOUNTS.COGS, parent: ACCOUNTS.EXPENSES, type: 'EXPENSE', ar: 'تكلفة البضاعة المباعة', en: 'Cost of goods sold' },
  { code: ACCOUNTS.PURCHASE_PRICE_VARIANCE, parent: ACCOUNTS.EXPENSES, type: 'EXPENSE', ar: 'فروق تكلفة مرتجعات المشتريات', en: 'Purchase return cost variance' },
  { code: ACCOUNTS.INVENTORY_LOSSES, parent: ACCOUNTS.EXPENSES, type: 'EXPENSE', ar: 'خسائر المخزون (تالف/فاقد/منتهي/جرد)', en: 'Inventory losses' },
  { code: ACCOUNTS.OPERATING_EXPENSES, parent: ACCOUNTS.EXPENSES, type: 'EXPENSE', ar: 'المصروفات التشغيلية', en: 'Operating expenses' },
  { code: ACCOUNTS.SALARIES, parent: ACCOUNTS.EXPENSES, type: 'EXPENSE', ar: 'المرتبات', en: 'Salaries' },
  { code: ACCOUNTS.SHIPPING_FEES, parent: ACCOUNTS.EXPENSES, type: 'EXPENSE', ar: 'رسوم وعمولات الشحن', en: 'Shipping fees & commissions' },
  { code: ACCOUNTS.SHIFT_SHORTAGE, parent: ACCOUNTS.EXPENSES, type: 'EXPENSE', ar: 'عجز الورديات', en: 'Shift shortage' },
  { code: ACCOUNTS.VOUCHER_GIFTS, parent: ACCOUNTS.EXPENSES, type: 'EXPENSE', ar: 'قسائم شراء مجانية (هدايا وتعويضات)', en: 'Free purchase vouchers (gifts & compensation)' },
];

export async function seedChartOfAccounts(prisma: PrismaClient | Tx) {
  for (const a of CHART) {
    const parent = a.parent ? await prisma.ledgerAccount.findUnique({ where: { code: a.parent } }) : null;
    await prisma.ledgerAccount.upsert({
      where: { code: a.code },
      create: { code: a.code, nameAr: a.ar, nameEn: a.en, type: a.type, parentId: parent?.id ?? null, isSystem: true },
      update: {},
    });
  }
}

/** Today's calendar date in Cairo as a DATE value (a sale at 01:00 Cairo belongs to that day, not to UTC yesterday). */
export function cairoDate(at = new Date()) {
  return new Date(`${at.toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' })}T00:00:00Z`);
}

/** The latest active period close (entries dated on or before it are refused), or null. */
export async function closedThrough(prisma: PrismaClient | Tx): Promise<Date | null> {
  const r = await prisma.periodClose.findFirst({ where: { reopenedAt: null }, orderBy: { closedThrough: 'desc' }, select: { closedThrough: true } });
  return r?.closedThrough ?? null;
}

export const isoDate = (d: Date) => d.toISOString().slice(0, 10);

/** Refuses a date inside a closed period with a clear message (the database trigger is the backstop). */
export async function assertPeriodOpen(prisma: PrismaClient | Tx, date: Date) {
  const locked = await closedThrough(prisma);
  if (locked && date.getTime() <= locked.getTime()) {
    throw new AppError(
      'PERIOD_CLOSED',
      `الفترة لحد ${isoDate(locked)} مقفولة؛ التاريخ ${isoDate(date)} لازم يكون بعدها (أو يُعاد فتح الفترة)`,
      HttpStatus.CONFLICT,
      { closedThrough: isoDate(locked), date: isoDate(date) },
    );
  }
}

export interface JournalLineInput {
  account: string; // ledger account code
  debit?: Prisma.Decimal | string | number;
  credit?: Prisma.Decimal | string | number;
  memo?: string;
  supplierId?: string;
  customerId?: string;
  employeeId?: string;
  shippingCompanyId?: string;
}

export interface JournalInput {
  date?: Date;
  branchId?: string | null;
  refType: string;
  refId: string;
  memo?: string;
  createdById: string;
  lines: JournalLineInput[];
}

/**
 * Posts a balanced double-entry journal inside the caller's transaction.
 * Zero lines are dropped; an entry with no lines is skipped. The database re-checks balance at COMMIT.
 */
export async function postJournal(tx: Tx, input: JournalInput): Promise<string | null> {
  const lines = input.lines
    .map((l) => ({ ...l, debit: money(l.debit ?? 0), credit: money(l.credit ?? 0) }))
    .filter((l) => !l.debit.isZero() || !l.credit.isZero());
  if (lines.length === 0) return null;
  const debit = sum(lines.map((l) => l.debit));
  const credit = sum(lines.map((l) => l.credit));
  if (!debit.equals(credit)) {
    throw new AppError('UNBALANCED_ENTRY', `Unbalanced journal (${debit.toFixed(2)} ≠ ${credit.toFixed(2)})`, HttpStatus.INTERNAL_SERVER_ERROR);
  }
  const codes = [...new Set(lines.map((l) => l.account))];
  const accounts = await tx.ledgerAccount.findMany({ where: { code: { in: codes } } });
  const byCode = new Map(accounts.map((a) => [a.code, a.id]));
  for (const c of codes) if (!byCode.has(c)) throw new Error(`Ledger account ${c} is missing (seed not run?)`);

  const entryDate = input.date ?? cairoDate();
  await assertPeriodOpen(tx, entryDate);
  const number = await nextSequence(tx, 'JOURNAL', { prefix: 'JE-', padding: 7 });
  const entry = await tx.journalEntry.create({
    data: {
      number: number.formatted,
      entryDate,
      branchId: input.branchId ?? null,
      refType: input.refType,
      refId: input.refId,
      memo: input.memo ?? null,
      createdById: input.createdById,
      lines: {
        create: lines.map((l) => ({
          ledgerAccountId: byCode.get(l.account)!,
          debit: new Prisma.Decimal(l.debit.toFixed(2)),
          credit: new Prisma.Decimal(l.credit.toFixed(2)),
          memo: l.memo ?? null,
          supplierId: l.supplierId ?? null,
          customerId: l.customerId ?? null,
          employeeId: l.employeeId ?? null,
          shippingCompanyId: l.shippingCompanyId ?? null,
        })),
      },
    },
  });
  return entry.id;
}

/** Balance of one account (debit − credit), e.g. to reconcile inventory value with the ledger. */
export async function accountBalance(prisma: PrismaClient | Tx, code: string): Promise<Prisma.Decimal> {
  const rows = await prisma.$queryRaw<{ balance: Prisma.Decimal | null }[]>`
    SELECT SUM(l.debit - l.credit) AS balance
    FROM journal_lines l JOIN ledger_accounts a ON a.id = l."ledgerAccountId"
    WHERE a.code = ${code}`;
  return rows[0]?.balance ?? new Prisma.Decimal(0);
}
