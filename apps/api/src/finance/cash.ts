import { randomUUID } from 'node:crypto';
import { Body, Controller, Get, HttpStatus, Param, Post, Req } from '@nestjs/common';
import { FinancialAccountType, FinancialTxnType, Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { assertBranchAccess } from '../auth/auth.guard';
import { AppRequest, AuthUser } from '../auth/auth.types';
import { auditCtx, CurrentUser, RequirePermission } from '../auth/decorators';
import { AppError } from '../common/errors';
import { nextSequence } from '../common/sequences';
import { parse, uuid } from '../common/validation';
import { PrismaService } from '../prisma/prisma.service';
import { ACCOUNTS, postJournal } from './ledger';

type Db = PrismaClient | Prisma.TransactionClient;

/** Creates a ledger sub-account under "Cash & banks" (1101, 1102, …) for a new cash box / bank / wallet. */
async function nextCashLedgerAccount(db: Db, nameAr: string, nameEn: string) {
  const parent = await db.ledgerAccount.findUniqueOrThrow({ where: { code: ACCOUNTS.CASH_AND_BANKS } });
  const siblings = await db.ledgerAccount.findMany({ where: { parentId: parent.id }, select: { code: true } });
  const next = Math.max(Number(ACCOUNTS.CASH_AND_BANKS), ...siblings.map((s) => Number(s.code)).filter((n) => !Number.isNaN(n))) + 1;
  return db.ledgerAccount.create({ data: { code: String(next), nameAr, nameEn, type: 'ASSET', parentId: parent.id, isSystem: false } });
}

export async function createFinancialAccount(db: Db, input: { branchId: string | null; name: string; type: FinancialAccountType; isDefault?: boolean; allowNegative?: boolean }) {
  const ledger = await nextCashLedgerAccount(db, input.name, input.name);
  return db.financialAccount.create({
    data: {
      branchId: input.branchId,
      name: input.name,
      type: input.type,
      ledgerAccountId: ledger.id,
      isDefault: input.isDefault ?? false,
      allowNegative: input.allowNegative ?? false,
    },
  });
}

/** Every active branch gets a main cash box (idempotent; runs at startup and at first-time setup). */
export async function ensureDefaultCashBoxes(db: Db) {
  const branches = await db.branch.findMany({ where: { status: 'ACTIVE' } });
  for (const b of branches) {
    const has = await db.financialAccount.findFirst({ where: { branchId: b.id, type: 'CASH_BOX', isDefault: true } });
    if (!has) await createFinancialAccount(db, { branchId: b.id, name: `الخزنة الرئيسية — ${b.nameAr}`, type: 'CASH_BOX', isDefault: true });
  }
}

/**
 * POS payment methods (R10) and the accounts they land in. Cash always goes to the cashier's shift cash box;
 * wallet / InstaPay / card each have one company-wide account. Cash on delivery is used by shipping orders (phase 12).
 */
/** Card payments taken by the website (Paymob); the money waits in its own account until Paymob pays out. */
export const ONLINE_METHOD_EN = 'Online (Paymob)';

export async function ensurePaymentMethods(db: Db) {
  const defs: { kind: 'CASH' | 'E_WALLET' | 'INSTAPAY' | 'CARD' | 'COD'; ar: string; en: string; account?: { type: FinancialAccountType; name: string }; active: boolean }[] = [
    { kind: 'CASH', ar: 'نقدي', en: 'Cash', active: true },
    { kind: 'E_WALLET', ar: 'محفظة إلكترونية', en: 'E-wallet', account: { type: 'E_WALLET', name: 'حساب المحفظة الإلكترونية' }, active: true },
    { kind: 'INSTAPAY', ar: 'InstaPay', en: 'InstaPay', account: { type: 'INSTAPAY', name: 'حساب InstaPay' }, active: true },
    { kind: 'COD', ar: 'الدفع عند الاستلام', en: 'Cash on delivery', active: false },
  ];
  if (!(await db.paymentMethod.findFirst({ where: { kind: 'OTHER', nameEn: ONLINE_METHOD_EN } }))) {
    const acc =
      (await db.financialAccount.findFirst({ where: { type: 'CARD_CLEARING', name: 'حساب Paymob (مدفوعات الموقع)' } })) ??
      (await createFinancialAccount(db, { branchId: null, name: 'حساب Paymob (مدفوعات الموقع)', type: 'CARD_CLEARING' }));
    // Not offered at the till: only website orders use it.
    await db.paymentMethod.create({ data: { kind: 'OTHER', nameAr: 'أونلاين (Paymob)', nameEn: ONLINE_METHOD_EN, financialAccountId: acc.id, isActive: false, sortOrder: 90 } });
  }
  await ensureCardMachines(db);
  for (const [i, d] of defs.entries()) {
    if (await db.paymentMethod.findFirst({ where: { kind: d.kind } })) continue;
    let accountId: string | null = null;
    if (d.account) {
      const acc =
        (await db.financialAccount.findFirst({ where: { type: d.account.type, branchId: null } })) ??
        (await createFinancialAccount(db, { branchId: null, name: d.account.name, type: d.account.type }));
      accountId = acc.id;
    }
    await db.paymentMethod.create({
      data: { kind: d.kind, nameAr: d.ar, nameEn: d.en, financialAccountId: accountId, usesDeviceCashBox: d.kind === 'CASH', isActive: d.active, sortOrder: i },
    });
  }
}

/**
 * The shop has two card machines, Fawry and Paymob; the cashier picks the one the card went through and each has its
 * own account, so each machine's settlement can be matched. The old single "Visa / card" method (and its account)
 * becomes the Fawry machine, keeping its history.
 */
export const CARD_MACHINES = [
  { en: 'Fawry machine', ar: 'ماكينة فوري', account: 'حساب ماكينة فوري', sortOrder: 3 },
  { en: 'Paymob machine', ar: 'ماكينة باي موب', account: 'حساب ماكينة باي موب', sortOrder: 4 },
] as const;

async function ensureCardMachines(db: Db) {
  const old = await db.paymentMethod.findFirst({ where: { kind: 'CARD', nameEn: 'Visa / card' } });
  if (old) {
    const fawry = CARD_MACHINES[0];
    await db.paymentMethod.update({ where: { id: old.id }, data: { nameAr: fawry.ar, nameEn: fawry.en, sortOrder: fawry.sortOrder } });
    if (old.financialAccountId) await db.financialAccount.update({ where: { id: old.financialAccountId }, data: { name: fawry.account } });
  }
  for (const m of CARD_MACHINES) {
    if (await db.paymentMethod.findFirst({ where: { kind: 'CARD', nameEn: m.en } })) continue;
    const acc =
      (await db.financialAccount.findFirst({ where: { type: 'CARD_CLEARING', name: m.account } })) ??
      (await createFinancialAccount(db, { branchId: null, name: m.account, type: 'CARD_CLEARING' }));
    await db.paymentMethod.create({ data: { kind: 'CARD', nameAr: m.ar, nameEn: m.en, financialAccountId: acc.id, usesDeviceCashBox: false, isActive: true, sortOrder: m.sortOrder } });
  }
}

export interface MoneyMovement {
  accountId: string;
  /** Signed: + money in, − money out. */
  amount: Prisma.Decimal;
  type: FinancialTxnType;
  refType: string;
  refId: string;
  journalEntryId?: string | null;
  /** Same id on both legs of a transfer between accounts. */
  transferPairId?: string | null;
  description?: string;
  userId: string;
}

/**
 * The only way a cash box / bank balance changes (R19: no direct balance edits). The conditional UPDATE refuses to
 * take a cash box below zero even with simultaneous payments; a CHECK constraint backs it up.
 */
export async function moveMoney(tx: Prisma.TransactionClient, m: MoneyMovement) {
  if (m.amount.isZero()) throw new Error('Money movement amount cannot be zero');
  const rows = await tx.$queryRaw<{ balance: Prisma.Decimal }[]>`
    UPDATE financial_accounts SET balance = balance + ${m.amount}
    WHERE id = ${m.accountId}::uuid AND status = 'ACTIVE' AND ("allowNegative" OR balance + ${m.amount} >= 0)
    RETURNING balance`;
  if (rows.length === 0) {
    const acc = await tx.financialAccount.findUnique({ where: { id: m.accountId } });
    if (!acc || acc.status !== 'ACTIVE') throw new AppError('NOT_FOUND', 'الخزنة غير موجودة', HttpStatus.NOT_FOUND);
    throw new AppError('INSUFFICIENT_FUNDS', `رصيد ${acc.name} غير كافٍ`, HttpStatus.CONFLICT, { available: acc.balance.toFixed(2) });
  }
  const number = await nextSequence(tx, 'TRX', { prefix: 'TRX-', padding: 7 });
  return tx.financialTransaction.create({
    data: {
      number: number.formatted,
      accountId: m.accountId,
      type: m.type,
      amount: m.amount,
      balanceAfter: rows[0]!.balance,
      refType: m.refType,
      refId: m.refId,
      journalEntryId: m.journalEntryId ?? null,
      transferPairId: m.transferPairId ?? null,
      description: m.description ?? null,
      userId: m.userId,
    },
  });
}

/** Ledger code of a financial account (for posting rules). */
export async function ledgerCodeOf(tx: Prisma.TransactionClient, accountId: string) {
  const acc = await tx.financialAccount.findUnique({ where: { id: accountId }, include: { ledgerAccount: true } });
  if (!acc || acc.status !== 'ACTIVE') throw new AppError('NOT_FOUND', 'الخزنة غير موجودة', HttpStatus.NOT_FOUND);
  return acc.ledgerAccount.code;
}

@Controller('financial-accounts')
export class FinancialAccountsController {
  constructor(private readonly prisma: PrismaService) {}

  /** Active cash boxes / accounts the user can pay from. Balances only for finance/purchasing roles. */
  @Get()
  async list(@CurrentUser() user: AuthUser) {
    const showBalance = ['finance.accounts.manage', 'purchases.manage', 'suppliers.manage'].some((p) => user.permissions.has(p as never));
    const rows = await this.prisma.financialAccount.findMany({
      where: { status: 'ACTIVE', ...(user.isSuperAdmin ? {} : { OR: [{ branchId: null }, { branchId: { in: user.branches.map((b) => b.id) } }] }) },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
      include: { branch: { select: { code: true, nameAr: true } } },
    });
    return rows.map((a) => ({
      id: a.id,
      name: a.name,
      type: a.type,
      isDefault: a.isDefault,
      branch: a.branch,
      balance: showBalance ? a.balance.toFixed(2) : null,
    }));
  }
}
