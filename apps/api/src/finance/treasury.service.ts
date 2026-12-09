import { randomUUID } from 'node:crypto';
import { Body, Controller, Get, HttpStatus, Injectable, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { money as toMoney } from '@saadawy/shared';
import { z } from 'zod';
import { AuditContext, AuditService } from '../audit/audit.service';
import { assertBranchAccess } from '../auth/auth.guard';
import { AppRequest, AuthUser } from '../auth/auth.types';
import { auditCtx, CurrentUser, RequirePermission } from '../auth/decorators';
import { AppError } from '../common/errors';
import { branchDocument } from '../common/sequences';
import { conflict, notFound, parse, uuid } from '../common/validation';
import { PrismaService } from '../prisma/prisma.service';
import { createFinancialAccount, ledgerCodeOf, moveMoney } from './cash';
import { ACCOUNTS, postJournal } from './ledger';

type Tx = Prisma.TransactionClient;
const D = (v: { toString(): string } | string) => new Prisma.Decimal(v.toString());

const amount = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d+(\.\d{1,2})?$/.test(v) && Number(v) > 0, 'المبلغ يجب أن يكون أكبر من صفر');

export const accountSchema = z.object({
  name: z.string().trim().min(2, 'أدخل اسم الحساب').max(80),
  type: z.enum(['CASH_BOX', 'BANK', 'E_WALLET', 'INSTAPAY', 'CARD_CLEARING']),
  branchId: z.string().uuid().optional().nullable(),
});

export const voucherSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('TRANSFER'), fromAccountId: z.string().uuid(), toAccountId: z.string().uuid(), amount, description: z.string().trim().min(3, 'اكتب البيان').max(300) }),
  z.object({ type: z.literal('DEPOSIT'), toAccountId: z.string().uuid(), purpose: z.enum(['CAPITAL', 'OTHER_INCOME']), amount, description: z.string().trim().min(3, 'اكتب البيان').max(300) }),
  z.object({ type: z.literal('WITHDRAWAL'), fromAccountId: z.string().uuid(), purpose: z.enum(['OWNER_DRAWINGS']), amount, description: z.string().trim().min(3, 'اكتب البيان').max(300) }),
]);

@Injectable()
export class TreasuryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  private async account(tx: Tx, user: AuthUser, id: string) {
    const a = await tx.financialAccount.findUnique({ where: { id }, include: { branch: true } });
    if (!a || a.status !== 'ACTIVE') throw notFound('الحساب');
    if (a.branchId) assertBranchAccess(user, a.branchId);
    return a;
  }

  async accounts(user: AuthUser) {
    const rows = await this.prisma.financialAccount.findMany({
      where: user.isSuperAdmin ? {} : { OR: [{ branchId: null }, { branchId: { in: user.branches.map((b) => b.id) } }] },
      orderBy: [{ status: 'asc' }, { isDefault: 'desc' }, { createdAt: 'asc' }],
      include: { branch: { select: { code: true, nameAr: true } }, ledgerAccount: { select: { code: true } }, devices: { select: { code: true, name: true } } },
    });
    return rows.map((a) => ({ ...a, balance: a.balance.toFixed(2), ledgerCode: a.ledgerAccount.code, ledgerAccount: undefined }));
  }

  async createAccount(user: AuthUser, ctx: AuditContext, input: z.infer<typeof accountSchema>) {
    return this.prisma.$transaction(async (tx) => {
      if (input.branchId) assertBranchAccess(user, input.branchId);
      const a = await createFinancialAccount(tx, { branchId: input.branchId ?? null, name: input.name, type: input.type });
      await this.audit.record(tx, { ...ctx, branchId: input.branchId ?? null }, { action: 'financial_account.create', entityType: 'FinancialAccount', entityId: a.id, after: input });
      return a;
    });
  }

  async updateAccount(user: AuthUser, ctx: AuditContext, id: string, input: { name?: string; status?: 'ACTIVE' | 'INACTIVE' }) {
    return this.prisma.$transaction(async (tx) => {
      const a = await tx.financialAccount.findUnique({ where: { id }, include: { devices: true, paymentMethods: { where: { isActive: true } } } });
      if (!a) throw notFound('الحساب');
      if (a.branchId) assertBranchAccess(user, a.branchId);
      if (input.status === 'INACTIVE') {
        if (!a.balance.isZero()) throw conflict('ACCOUNT_HAS_BALANCE', 'لا يمكن إيقاف حساب له رصيد؛ حوّل رصيده أولًا');
        if (a.isDefault) throw conflict('ACCOUNT_IN_USE', 'لا يمكن إيقاف الخزنة الرئيسية للفرع');
        if (a.devices.length || a.paymentMethods.length) throw conflict('ACCOUNT_IN_USE', 'الحساب مرتبط بجهاز كاشير أو طريقة دفع');
      }
      const updated = await tx.financialAccount.update({ where: { id }, data: input });
      if (input.name) await tx.ledgerAccount.update({ where: { id: a.ledgerAccountId }, data: { nameAr: input.name, nameEn: input.name } });
      await this.audit.record(tx, { ...ctx, branchId: a.branchId }, { action: 'financial_account.update', entityType: 'FinancialAccount', entityId: id, before: { name: a.name, status: a.status }, after: input });
      return updated;
    });
  }

  /** Account statement (R19): every movement with the running balance after it. */
  async statement(user: AuthUser, id: string, from?: Date, to?: Date, page = 1, pageSize = 100) {
    const a = await this.prisma.financialAccount.findUnique({ where: { id } });
    if (!a) throw notFound('الحساب');
    if (a.branchId) assertBranchAccess(user, a.branchId);
    const where: Prisma.FinancialTransactionWhereInput = {
      accountId: id,
      ...(from || to ? { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lt: new Date(to.getTime() + 86_400_000) } : {}) } } : {}),
    };
    const [total, rows, sums, before] = await Promise.all([
      this.prisma.financialTransaction.count({ where }),
      this.prisma.financialTransaction.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize }),
      this.prisma.$queryRaw<{ inflow: Prisma.Decimal | null; outflow: Prisma.Decimal | null }[]>`
        SELECT SUM(amount) FILTER (WHERE amount > 0) AS inflow, -SUM(amount) FILTER (WHERE amount < 0) AS outflow
        FROM financial_transactions WHERE "accountId" = ${id}::uuid
          ${from ? Prisma.sql`AND "createdAt" >= ${from}` : Prisma.empty}
          ${to ? Prisma.sql`AND "createdAt" < ${new Date(to.getTime() + 86_400_000)}` : Prisma.empty}`,
      from
        ? this.prisma.financialTransaction.findFirst({ where: { accountId: id, createdAt: { lt: from } }, orderBy: { createdAt: 'desc' }, select: { balanceAfter: true } })
        : Promise.resolve(null),
    ]);
    const users = new Map((await this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.userId))] } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
    return {
      account: { id: a.id, name: a.name, type: a.type, balance: a.balance.toFixed(2) },
      opening: from ? (before?.balanceAfter ?? D(0)).toFixed(2) : '0.00',
      inflow: (sums[0]?.inflow ?? D(0)).toFixed(2),
      outflow: (sums[0]?.outflow ?? D(0)).toFixed(2),
      total,
      page,
      pageSize,
      items: rows.map((r) => ({ ...r, amount: r.amount.toFixed(2), balanceAfter: r.balanceAfter.toFixed(2), userName: users.get(r.userId) ?? null })),
    };
  }

  /**
   * Treasury voucher (R19) — one transaction for the document, the journal and the balance changes.
   * A transfer touches only the two cash ledger accounts: it is never revenue or expense.
   */
  async createVoucher(user: AuthUser, ctx: AuditContext, input: z.infer<typeof voucherSchema>) {
    return this.prisma.$transaction(async (tx) => {
      const value = D(toMoney(input.amount).toFixed(2));
      const from = 'fromAccountId' in input ? await this.account(tx, user, input.fromAccountId) : null;
      const to = 'toAccountId' in input ? await this.account(tx, user, input.toAccountId) : null;
      if (from && to && from.id === to.id) throw new AppError('VALIDATION_FAILED', 'لا يمكن التحويل لنفس الحساب', HttpStatus.UNPROCESSABLE_ENTITY);
      const branch = (from ?? to)!.branch ?? (await tx.branch.findFirstOrThrow({ orderBy: { createdAt: 'asc' } }));
      const prefix = input.type === 'TRANSFER' ? 'TRF' : input.type === 'DEPOSIT' ? 'DEP' : 'WDR';
      const number = (await branchDocument(tx, prefix, branch.code)).formatted;
      const id = randomUUID();
      const purpose = input.type === 'TRANSFER' ? 'TRANSFER' : input.purpose;
      const counterAccount = { CAPITAL: ACCOUNTS.OPENING_BALANCES, OTHER_INCOME: ACCOUNTS.OTHER_INCOME, OWNER_DRAWINGS: ACCOUNTS.OWNER_DRAWINGS, TRANSFER: null }[purpose];
      const lines = [
        ...(to ? [{ account: await ledgerCodeOf(tx, to.id), debit: value }] : [{ account: counterAccount!, debit: value }]),
        ...(from ? [{ account: await ledgerCodeOf(tx, from.id), credit: value }] : [{ account: counterAccount!, credit: value }]),
      ];
      const journalEntryId = await postJournal(tx, { branchId: branch.id, refType: 'CASH_VOUCHER', refId: id, memo: `${number} — ${input.description}`, createdById: user.id, lines });
      // Money leaves first: a transfer from a box without enough cash fails before anything is credited.
      // Both legs of a transfer carry the voucher id as transferPairId so reports can pair them.
      const pair = input.type === 'TRANSFER' ? id : null;
      if (from) {
        await moveMoney(tx, { accountId: from.id, amount: value.negated(), type: input.type === 'TRANSFER' ? 'TRANSFER_OUT' : 'WITHDRAWAL', refType: 'CASH_VOUCHER', refId: id, journalEntryId, transferPairId: pair, description: `${number} — ${input.description}`, userId: user.id });
      }
      if (to) {
        await moveMoney(tx, { accountId: to.id, amount: value, type: input.type === 'TRANSFER' ? 'TRANSFER_IN' : 'DEPOSIT', refType: 'CASH_VOUCHER', refId: id, journalEntryId, transferPairId: pair, description: `${number} — ${input.description}`, userId: user.id });
      }
      const v = await tx.cashVoucher.create({
        data: { id, number, type: input.type, fromAccountId: from?.id ?? null, toAccountId: to?.id ?? null, amount: value, purpose, description: input.description, journalEntryId, branchId: branch.id, createdById: user.id },
      });
      await this.audit.record(tx, { ...ctx, branchId: branch.id }, { action: `finance.${input.type.toLowerCase()}`, entityType: 'CashVoucher', entityId: id, after: { number, amount: value.toFixed(2), from: from?.name, to: to?.name, purpose, description: input.description } });
      return { ...v, amount: v.amount.toFixed(2) };
    });
  }

  async vouchers(user: AuthUser, f: { type?: 'TRANSFER' | 'DEPOSIT' | 'WITHDRAWAL'; accountId?: string; page: number; pageSize: number }) {
    const where: Prisma.CashVoucherWhereInput = {
      ...(f.type ? { type: f.type } : {}),
      ...(f.accountId ? { OR: [{ fromAccountId: f.accountId }, { toAccountId: f.accountId }] } : {}),
      ...(user.isSuperAdmin ? {} : { OR: [{ branchId: null }, { branchId: { in: user.branches.map((b) => b.id) } }] }),
    };
    const [total, rows] = await Promise.all([
      this.prisma.cashVoucher.count({ where }),
      this.prisma.cashVoucher.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (f.page - 1) * f.pageSize, take: f.pageSize }),
    ]);
    const accIds = [...new Set(rows.flatMap((r) => [r.fromAccountId, r.toAccountId]).filter((x): x is string => !!x))];
    const accounts = new Map((await this.prisma.financialAccount.findMany({ where: { id: { in: accIds } }, select: { id: true, name: true } })).map((a) => [a.id, a.name]));
    const users = new Map((await this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.createdById))] } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
    return {
      total,
      page: f.page,
      pageSize: f.pageSize,
      items: rows.map((r) => ({
        ...r,
        amount: r.amount.toFixed(2),
        fromName: r.fromAccountId ? accounts.get(r.fromAccountId) ?? null : null,
        toName: r.toAccountId ? accounts.get(r.toAccountId) ?? null : null,
        userName: users.get(r.createdById) ?? null,
      })),
    };
  }
}

@Controller()
export class TreasuryController {
  constructor(private readonly treasury: TreasuryService) {}

  @Get('treasury/accounts')
  @RequirePermission('finance.accounts.manage')
  accounts(@CurrentUser() user: AuthUser) {
    return this.treasury.accounts(user);
  }

  @Post('treasury/accounts')
  @RequirePermission('finance.accounts.manage')
  create(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.treasury.createAccount(user, auditCtx(req), parse(accountSchema, body));
  }

  @Patch('treasury/accounts/:id')
  @RequirePermission('finance.accounts.manage')
  update(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.treasury.updateAccount(user, auditCtx(req), parse(uuid, id), parse(z.object({ name: z.string().trim().min(2).max(80).optional(), status: z.enum(['ACTIVE', 'INACTIVE']).optional() }), body));
  }

  @Get('treasury/accounts/:id/statement')
  @RequirePermission('finance.accounts.manage')
  statement(@CurrentUser() user: AuthUser, @Param('id') id: string, @Query() query: unknown) {
    const q = parse(
      z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(500).default(100) }),
      query,
    );
    return this.treasury.statement(user, parse(uuid, id), q.from, q.to, q.page, q.pageSize);
  }

  @Post('treasury/vouchers')
  @RequirePermission('finance.accounts.manage')
  voucher(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.treasury.createVoucher(user, auditCtx(req), parse(voucherSchema, body));
  }

  @Get('treasury/vouchers')
  @RequirePermission('finance.accounts.manage')
  vouchers(@CurrentUser() user: AuthUser, @Query() query: unknown) {
    const q = parse(
      z.object({ type: z.enum(['TRANSFER', 'DEPOSIT', 'WITHDRAWAL']).optional(), accountId: z.string().uuid().optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) }),
      query,
    );
    return this.treasury.vouchers(user, q);
  }
}
