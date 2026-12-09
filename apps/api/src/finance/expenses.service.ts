import { randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { Body, Controller, Get, HttpCode, HttpStatus, Injectable, Param, Patch, Post, Query, Req, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Prisma, PrismaClient } from '@prisma/client';
import { money as toMoney } from '@saadawy/shared';
import { z } from 'zod';
import { AuditContext, AuditService } from '../audit/audit.service';
import { assertBranchAccess } from '../auth/auth.guard';
import { AppRequest, AuthUser } from '../auth/auth.types';
import { auditCtx, CurrentUser, RequirePermission } from '../auth/decorators';
import { AppError } from '../common/errors';
import { branchDocument } from '../common/sequences';
import { conflict, notFound, parse, uuid } from '../common/validation';
import { env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { ledgerCodeOf, moveMoney } from './cash';
import { ACCOUNTS, assertPeriodOpen, postJournal } from './ledger';

type Db = PrismaClient | Prisma.TransactionClient;

/** Default expense categories from the requirements (R20). Each gets its own ledger account under 5300. */
const DEFAULT_CATEGORIES: [string, string][] = [
  ['الإيجار', 'Rent'],
  ['الكهرباء', 'Electricity'],
  ['الإنترنت والاتصالات', 'Internet & phone'],
  ['الشحن والتوصيل', 'Shipping & delivery'],
  ['الصيانة', 'Maintenance'],
  ['التسويق والإعلان', 'Marketing'],
  ['مصروفات تشغيلية', 'Operating supplies'],
  ['مصروفات أخرى', 'Other expenses'],
];

async function nextExpenseAccount(db: Db, nameAr: string, nameEn: string) {
  const parent = await db.ledgerAccount.findUniqueOrThrow({ where: { code: ACCOUNTS.OPERATING_EXPENSES } });
  const siblings = await db.ledgerAccount.findMany({ where: { parentId: parent.id }, select: { code: true } });
  const next = Math.max(Number(ACCOUNTS.OPERATING_EXPENSES), ...siblings.map((s) => Number(s.code)).filter((n) => !Number.isNaN(n))) + 1;
  return db.ledgerAccount.create({ data: { code: String(next), nameAr, nameEn, type: 'EXPENSE', parentId: parent.id } });
}

export async function ensureExpenseCategories(db: Db) {
  if (await db.expenseCategory.count()) return;
  for (const [ar, en] of DEFAULT_CATEGORIES) {
    const acc = await nextExpenseAccount(db, ar, en);
    await db.expenseCategory.create({ data: { nameAr: ar, nameEn: en, ledgerAccountId: acc.id } });
  }
}

const amount = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d+(\.\d{1,2})?$/.test(v) && Number(v) > 0, 'المبلغ يجب أن يكون أكبر من صفر');

export const expenseSchema = z.object({
  categoryId: z.string().uuid(),
  accountId: z.string().uuid(),
  amount,
  expenseDate: z.coerce.date(),
  description: z.string().trim().min(3, 'اكتب وصف المصروف').max(500),
  employeeId: z.string().uuid().optional().nullable(),
  /** Approve immediately (only for users who hold finance.expenses.approve). */
  approveNow: z.boolean().default(false),
});

export const listExpensesSchema = z.object({
  approval: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional(),
  categoryId: z.string().uuid().optional(),
  accountId: z.string().uuid().optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  q: z.string().trim().max(60).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

const MAX_FILE = 5 * 1024 * 1024;
function sniff(buf: Buffer): 'jpg' | 'png' | 'webp' | 'pdf' | null {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length > 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (buf.length > 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') return 'pdf';
  return null;
}

@Injectable()
export class ExpensesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  categories() {
    return this.prisma.expenseCategory.findMany({ orderBy: { nameAr: 'asc' }, include: { ledgerAccount: { select: { code: true } } } });
  }

  async createCategory(ctx: AuditContext, input: { nameAr: string; nameEn?: string | null }) {
    return this.prisma.$transaction(async (tx) => {
      if (await tx.expenseCategory.findUnique({ where: { nameAr: input.nameAr } })) throw conflict('NAME_TAKEN', 'التصنيف موجود بالفعل', { fields: { nameAr: 'التصنيف موجود بالفعل' } });
      const acc = await nextExpenseAccount(tx, input.nameAr, input.nameEn ?? input.nameAr);
      const c = await tx.expenseCategory.create({ data: { nameAr: input.nameAr, nameEn: input.nameEn ?? null, ledgerAccountId: acc.id } });
      await this.audit.record(tx, ctx, { action: 'expense_category.create', entityType: 'ExpenseCategory', entityId: c.id, after: input });
      return c;
    });
  }

  async updateCategory(ctx: AuditContext, id: string, input: { nameAr?: string; nameEn?: string | null; status?: 'ACTIVE' | 'INACTIVE' }) {
    return this.prisma.$transaction(async (tx) => {
      const c = await tx.expenseCategory.findUnique({ where: { id } });
      if (!c) throw notFound('التصنيف');
      const u = await tx.expenseCategory.update({ where: { id }, data: input });
      if (input.nameAr) await tx.ledgerAccount.update({ where: { id: c.ledgerAccountId }, data: { nameAr: input.nameAr, nameEn: input.nameEn ?? input.nameAr } });
      await this.audit.record(tx, ctx, { action: 'expense_category.update', entityType: 'ExpenseCategory', entityId: id, before: c, after: input });
      return u;
    });
  }

  /** Posting happens only on approval: Dr expense category / Cr cash box, and the box balance goes down. */
  private async approveInTx(tx: Prisma.TransactionClient, user: AuthUser, ctx: AuditContext, id: string) {
    const [locked] = await tx.$queryRaw<{ approval: string }[]>`SELECT approval FROM expenses WHERE id = ${id}::uuid FOR UPDATE`;
    if (!locked) throw notFound('المصروف');
    if (locked.approval !== 'PENDING') throw conflict('EXPENSE_STATE', 'المصروف ليس بانتظار الاعتماد');
    const e = await tx.expense.findUniqueOrThrow({ where: { id }, include: { category: { include: { ledgerAccount: true } }, account: true } });
    assertBranchAccess(user, e.branchId);
    const journalEntryId = await postJournal(tx, {
      branchId: e.branchId,
      refType: 'EXPENSE',
      refId: e.id,
      memo: `${e.number} — ${e.category.nameAr}: ${e.description ?? ''}`,
      createdById: user.id,
      lines: [
        { account: e.category.ledgerAccount.code, debit: e.amount, employeeId: e.employeeId ?? undefined },
        { account: await ledgerCodeOf(tx, e.accountId), credit: e.amount },
      ],
      date: e.expenseDate,
    });
    await moveMoney(tx, { accountId: e.accountId, amount: e.amount.negated(), type: 'EXPENSE', refType: 'EXPENSE', refId: e.id, journalEntryId, description: `${e.number} — ${e.category.nameAr}`, userId: user.id });
    await tx.expense.update({ where: { id }, data: { approval: 'APPROVED', approvedById: user.id, approvedAt: new Date(), journalEntryId } });
    await this.audit.record(tx, { ...ctx, branchId: e.branchId }, { action: 'expense.approve', entityType: 'Expense', entityId: id, after: { number: e.number, amount: e.amount.toFixed(2), account: e.account.name } });
  }

  async create(user: AuthUser, ctx: AuditContext, input: z.infer<typeof expenseSchema>) {
    if (input.approveNow && !user.permissions.has('finance.expenses.approve')) throw new AppError('FORBIDDEN', 'ليس لديك صلاحية اعتماد المصروفات', HttpStatus.FORBIDDEN);
    const id = await this.prisma.$transaction(async (tx) => {
      const category = await tx.expenseCategory.findUnique({ where: { id: input.categoryId } });
      if (!category || category.status !== 'ACTIVE') throw notFound('التصنيف');
      const account = await tx.financialAccount.findUnique({ where: { id: input.accountId }, include: { branch: true } });
      if (!account || account.status !== 'ACTIVE') throw notFound('الخزنة');
      const branch = account.branch ?? (await tx.branch.findFirstOrThrow({ where: user.isSuperAdmin ? {} : { id: { in: user.branches.map((b) => b.id) } }, orderBy: { createdAt: 'asc' } }));
      assertBranchAccess(user, branch.id);
      // An expense dated in a closed month could never be approved: refuse it now, not at approval.
      await assertPeriodOpen(tx, input.expenseDate);
      if (input.employeeId) {
        const emp = await tx.employee.findUnique({ where: { id: input.employeeId }, select: { id: true } });
        if (!emp) throw new AppError('VALIDATION_FAILED', 'الموظف غير موجود', HttpStatus.UNPROCESSABLE_ENTITY, { fields: { employeeId: 'الموظف غير موجود' } });
      }
      const number = (await branchDocument(tx, 'EXP', branch.code)).formatted;
      const e = await tx.expense.create({
        data: {
          id: randomUUID(),
          number,
          branchId: branch.id,
          categoryId: category.id,
          accountId: account.id,
          amount: new Prisma.Decimal(toMoney(input.amount).toFixed(2)),
          expenseDate: input.expenseDate,
          description: input.description,
          employeeId: input.employeeId ?? null,
          createdById: user.id,
        },
      });
      await this.audit.record(tx, { ...ctx, branchId: branch.id }, { action: 'expense.create', entityType: 'Expense', entityId: e.id, after: { number, category: category.nameAr, amount: input.amount, description: input.description } });
      if (input.approveNow) await this.approveInTx(tx, user, ctx, e.id);
      return e.id;
    });
    return this.get(user, id);
  }

  async approve(user: AuthUser, ctx: AuditContext, id: string) {
    await this.prisma.$transaction((tx) => this.approveInTx(tx, user, ctx, id));
    return this.get(user, id);
  }

  async reject(user: AuthUser, ctx: AuditContext, id: string, reason: string) {
    await this.prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<{ approval: string; branchId: string }[]>`SELECT approval, "branchId" FROM expenses WHERE id = ${id}::uuid FOR UPDATE`;
      if (!locked) throw notFound('المصروف');
      assertBranchAccess(user, locked.branchId);
      if (locked.approval !== 'PENDING') throw conflict('EXPENSE_STATE', 'المصروف ليس بانتظار الاعتماد');
      await tx.expense.update({ where: { id }, data: { approval: 'REJECTED', approvedById: user.id, approvedAt: new Date(), rejectReason: reason } });
      await this.audit.record(tx, ctx, { action: 'expense.reject', entityType: 'Expense', entityId: id, reason });
    });
    return this.get(user, id);
  }

  async get(user: AuthUser, id: string) {
    const e = await this.prisma.expense.findUnique({ where: { id }, include: { category: true, account: { select: { id: true, name: true } }, branch: { select: { code: true, nameAr: true } } } });
    if (!e) throw notFound('المصروف');
    assertBranchAccess(user, e.branchId);
    const users = new Map((await this.prisma.user.findMany({ where: { id: { in: [e.createdById, e.approvedById].filter((x): x is string => !!x) } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
    const employee = e.employeeId ? await this.prisma.employee.findUnique({ where: { id: e.employeeId }, select: { id: true, code: true, name: true } }) : null;
    return { ...e, amount: e.amount.toFixed(2), employee, createdByName: users.get(e.createdById) ?? null, approvedByName: e.approvedById ? users.get(e.approvedById) ?? null : null };
  }

  async list(user: AuthUser, f: z.infer<typeof listExpensesSchema>) {
    const where: Prisma.ExpenseWhereInput = {
      ...(f.approval ? { approval: f.approval } : {}),
      ...(f.categoryId ? { categoryId: f.categoryId } : {}),
      ...(f.accountId ? { accountId: f.accountId } : {}),
      ...(f.from || f.to ? { expenseDate: { ...(f.from ? { gte: f.from } : {}), ...(f.to ? { lte: f.to } : {}) } } : {}),
      ...(f.q ? { OR: [{ number: { contains: f.q, mode: 'insensitive' } }, { description: { contains: f.q, mode: 'insensitive' } }] } : {}),
      ...(user.isSuperAdmin ? {} : { branchId: { in: user.branches.map((b) => b.id) } }),
      // Without approval rights a user sees only the expenses they recorded.
      ...(user.permissions.has('finance.expenses.approve') || user.permissions.has('finance.ledger.view') ? {} : { createdById: user.id }),
    };
    const [total, rows, sums] = await Promise.all([
      this.prisma.expense.count({ where }),
      this.prisma.expense.findMany({ where, orderBy: [{ expenseDate: 'desc' }, { createdAt: 'desc' }], skip: (f.page - 1) * f.pageSize, take: f.pageSize, include: { category: { select: { nameAr: true, nameEn: true } }, account: { select: { name: true } } } }),
      this.prisma.expense.groupBy({ by: ['approval'], where, _sum: { amount: true } }),
    ]);
    const users = new Map((await this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.createdById))] } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
    const empIds = [...new Set(rows.map((r) => r.employeeId).filter((x): x is string => !!x))];
    const employees = new Map((empIds.length ? await this.prisma.employee.findMany({ where: { id: { in: empIds } }, select: { id: true, code: true, name: true } }) : []).map((x) => [x.id, x]));
    const sumOf = (a: string) => (sums.find((s) => s.approval === a)?._sum.amount ?? new Prisma.Decimal(0)).toFixed(2);
    return {
      total,
      page: f.page,
      pageSize: f.pageSize,
      totals: { approved: sumOf('APPROVED'), pending: sumOf('PENDING'), rejected: sumOf('REJECTED') },
      items: rows.map((r) => ({ ...r, amount: r.amount.toFixed(2), employee: r.employeeId ? employees.get(r.employeeId) ?? null : null, createdByName: users.get(r.createdById) ?? null })),
    };
  }

  /** Employees an expense can be charged to (names only, no salary data), limited to the user's branches. */
  employeeOptions(user: AuthUser) {
    return this.prisma.employee.findMany({
      where: { status: { not: 'TERMINATED' }, ...(user.isSuperAdmin ? {} : { branchId: { in: user.branches.map((b) => b.id) } }) },
      select: { id: true, code: true, name: true },
      orderBy: { name: 'asc' },
    });
  }

  /** Receipt photo / PDF (R20). Content-sniffed; stored under storage/expenses/<id>/. */
  async attach(user: AuthUser, ctx: AuditContext, id: string, file: { buffer: Buffer } | undefined) {
    if (!file) throw new AppError('VALIDATION_FAILED', 'اختر ملفًا', HttpStatus.UNPROCESSABLE_ENTITY);
    const ext = sniff(file.buffer);
    if (!ext) throw new AppError('INVALID_FILE', 'المرفق يجب أن يكون صورة (JPG/PNG/WEBP) أو PDF', HttpStatus.UNPROCESSABLE_ENTITY);
    const e = await this.prisma.expense.findUnique({ where: { id } });
    if (!e) throw notFound('المصروف');
    assertBranchAccess(user, e.branchId);
    if (e.createdById !== user.id && !user.permissions.has('finance.expenses.approve')) throw new AppError('FORBIDDEN', 'لا يمكنك تعديل مصروف سجله غيرك', HttpStatus.FORBIDDEN);
    const root = resolve(env().STORAGE_DIR);
    const relative = join('expenses', id, `${randomUUID()}.${ext}`);
    const full = resolve(root, relative);
    if (!full.startsWith(root + sep)) throw new AppError('FORBIDDEN', 'مسار غير مسموح', HttpStatus.FORBIDDEN);
    await mkdir(resolve(full, '..'), { recursive: true });
    await writeFile(full, file.buffer);
    const old = e.attachmentPath;
    await this.prisma.$transaction(async (tx) => {
      await tx.expense.update({ where: { id }, data: { attachmentPath: relative.split(sep).join('/') } });
      await this.audit.record(tx, ctx, { action: 'expense.attachment', entityType: 'Expense', entityId: id, before: { path: old }, after: { path: relative } });
    });
    if (old) await unlink(resolve(root, old)).catch(() => undefined);
    return this.get(user, id);
  }
}

@Controller()
export class ExpensesController {
  constructor(private readonly expenses: ExpensesService) {}

  @Get('expense-categories')
  @RequirePermission('finance.expenses.create')
  categories() {
    return this.expenses.categories();
  }

  @Post('expense-categories')
  @RequirePermission('finance.expenses.approve')
  createCategory(@Body() body: unknown, @Req() req: AppRequest) {
    return this.expenses.createCategory(auditCtx(req), parse(z.object({ nameAr: z.string().trim().min(2).max(80), nameEn: z.string().trim().max(80).optional().nullable() }), body));
  }

  @Patch('expense-categories/:id')
  @RequirePermission('finance.expenses.approve')
  updateCategory(@Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.expenses.updateCategory(auditCtx(req), parse(uuid, id), parse(z.object({ nameAr: z.string().trim().min(2).max(80).optional(), nameEn: z.string().trim().max(80).optional().nullable(), status: z.enum(['ACTIVE', 'INACTIVE']).optional() }), body));
  }

  @Get('expenses')
  @RequirePermission('finance.expenses.create')
  list(@CurrentUser() user: AuthUser, @Query() query: unknown) {
    return this.expenses.list(user, parse(listExpensesSchema, query));
  }

  @Get('expenses/employee-options')
  @RequirePermission('finance.expenses.create')
  employeeOptions(@CurrentUser() user: AuthUser) {
    return this.expenses.employeeOptions(user);
  }

  @Get('expenses/:id')
  @RequirePermission('finance.expenses.create')
  get(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.expenses.get(user, parse(uuid, id));
  }

  @Post('expenses')
  @RequirePermission('finance.expenses.create')
  create(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.expenses.create(user, auditCtx(req), parse(expenseSchema, body));
  }

  @Post('expenses/:id/approve')
  @HttpCode(200)
  @RequirePermission('finance.expenses.approve')
  approve(@CurrentUser() user: AuthUser, @Param('id') id: string, @Req() req: AppRequest) {
    return this.expenses.approve(user, auditCtx(req), parse(uuid, id));
  }

  @Post('expenses/:id/reject')
  @HttpCode(200)
  @RequirePermission('finance.expenses.approve')
  reject(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.expenses.reject(user, auditCtx(req), parse(uuid, id), parse(z.object({ reason: z.string().trim().min(3, 'اكتب سبب الرفض').max(300) }), body).reason);
  }

  @Post('expenses/:id/attachment')
  @HttpCode(200)
  @RequirePermission('finance.expenses.create')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_FILE, files: 1 } }))
  attach(@CurrentUser() user: AuthUser, @Param('id') id: string, @UploadedFile() file: { buffer: Buffer } | undefined, @Req() req: AppRequest) {
    return this.expenses.attach(user, auditCtx(req), parse(uuid, id), file);
  }
}
