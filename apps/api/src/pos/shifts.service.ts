import { randomUUID } from 'node:crypto';
import { Body, Controller, Get, HttpCode, HttpStatus, Injectable, Param, Patch, Post, Query, Req } from '@nestjs/common';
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
import { createFinancialAccount, ledgerCodeOf, moveMoney } from '../finance/cash';
import { ACCOUNTS, postJournal } from '../finance/ledger';
import { PrismaService } from '../prisma/prisma.service';

type Tx = Prisma.TransactionClient;
const D = (v: string | number | Prisma.Decimal) => new Prisma.Decimal(v.toString());
const moneyStr = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d+(\.\d{1,2})?$/.test(v), 'مبلغ غير صحيح');

/** Device id sent by the POS browser (bound once per cashier PC). */
export const DEVICE_HEADER = 'x-device-id';

export async function requireDevice(tx: Tx | PrismaService, user: AuthUser, deviceId: string | undefined) {
  if (!deviceId || !z.string().uuid().safeParse(deviceId).success) {
    throw new AppError('DEVICE_REQUIRED', 'هذا الجهاز غير مسجل كجهاز كاشير', HttpStatus.PRECONDITION_REQUIRED);
  }
  const d = await tx.device.findUnique({ where: { id: deviceId }, include: { branch: true } });
  if (!d || d.status !== 'ACTIVE') throw new AppError('DEVICE_REQUIRED', 'جهاز الكاشير غير موجود أو موقوف', HttpStatus.PRECONDITION_REQUIRED);
  assertBranchAccess(user, d.branchId);
  return d;
}

/** The open shift of a device, locked for the duration of the caller's transaction. */
export async function requireOpenShift(tx: Tx, deviceId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM shifts WHERE "deviceId" = ${deviceId}::uuid AND status = 'OPEN' FOR SHARE`;
  if (!rows[0]) throw new AppError('SHIFT_REQUIRED', 'افتح وردية على هذا الجهاز أولًا', HttpStatus.PRECONDITION_REQUIRED);
  return tx.shift.findUniqueOrThrow({ where: { id: rows[0].id } });
}

/**
 * The cashier's own cash box in a branch (old system: "خزنة كاشير (صابر)"), made the first time they open a shift there.
 * Cash taken in a shift goes into the box of the user who opened it, whichever till device they sell on, so each
 * cashier answers for their own drawer and the owner sees every cashier's balance on the cash page.
 */
export async function userCashBox(tx: Tx, user: { id: string }, branchId: string) {
  const mine = await tx.financialAccount.findFirst({ where: { userId: user.id, branchId } });
  if (mine) {
    if (mine.status !== 'ACTIVE') throw conflict('CASH_BOX_INACTIVE', `خزنتك (${mine.name}) موقوفة — فعّلها من صفحة الخزن`);
    return mine;
  }
  const u = await tx.user.findUniqueOrThrow({ where: { id: user.id }, select: { displayName: true } });
  const box = await createFinancialAccount(tx, { branchId, name: `خزنة ${u.displayName}`, type: 'CASH_BOX' });
  return tx.financialAccount.update({ where: { id: box.id }, data: { userId: user.id } });
}

export interface MethodCount {
  methodId: string;
  nameAr: string;
  nameEn: string;
  kind: string;
  expected: string;
  counted: string | null;
  difference: string | null;
}

/**
 * What each non-cash till method (wallet, InstaPay, each card machine) should show for a shift: what was taken in it
 * minus what was refunded to it. These land in company-wide accounts, so the shift's own figures are the reference.
 */
async function nonCashExpected(db: Tx | PrismaService, shiftId: string) {
  return db.$queryRaw<{ methodId: string; nameAr: string; nameEn: string; kind: string; expected: Prisma.Decimal }[]>`
    SELECT m.id AS "methodId", m."nameAr", m."nameEn", m.kind::text,
      COALESCE((SELECT SUM(p.amount) FROM payments p JOIN sales_invoices i ON i.id = p."invoiceId" WHERE i."shiftId" = ${shiftId}::uuid AND p."methodId" = m.id), 0)
      - COALESCE((SELECT SUM(r."cashRefund") FROM returns r WHERE r."shiftId" = ${shiftId}::uuid AND r."refundAccountId" = m."financialAccountId"), 0) AS expected
    FROM payment_methods m
    WHERE m.kind IN ('E_WALLET', 'INSTAPAY', 'CARD') AND m."financialAccountId" IS NOT NULL
      AND (m."isActive" OR EXISTS (SELECT 1 FROM payments p JOIN sales_invoices i ON i.id = p."invoiceId" WHERE i."shiftId" = ${shiftId}::uuid AND p."methodId" = m.id))
    ORDER BY m."sortOrder"`;
}

/**
 * Posts a cash difference (opening or closing count): shortage → expense, overage → income, and the cash box
 * balance is aligned with what is physically in the drawer.
 */
async function postCashDifference(tx: Tx, user: AuthUser, shift: { id: string; number: string; branchId: string; cashAccountId: string }, diff: Prisma.Decimal, label: string) {
  if (diff.isZero()) return null;
  const cash = await ledgerCodeOf(tx, shift.cashAccountId);
  const amt = diff.abs();
  const journalEntryId = await postJournal(tx, {
    branchId: shift.branchId,
    refType: 'SHIFT',
    refId: shift.id,
    memo: `${label} — ${shift.number}`,
    createdById: user.id,
    lines: diff.greaterThan(0)
      ? [
          { account: cash, debit: amt },
          { account: ACCOUNTS.SHIFT_OVERAGE, credit: amt },
        ]
      : [
          { account: ACCOUNTS.SHIFT_SHORTAGE, debit: amt },
          { account: cash, credit: amt },
        ],
  });
  await moveMoney(tx, { accountId: shift.cashAccountId, amount: diff, type: 'SHIFT_DIFFERENCE', refType: 'SHIFT', refId: shift.id, journalEntryId, description: label, userId: user.id });
  return journalEntryId;
}

@Injectable()
export class ShiftsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Cashier device. Cash boxes belong to the cashiers (see userCashBox), not to the device. */
  async createDevice(user: AuthUser, ctx: AuditContext, input: { code: string; name: string; branchId?: string }) {
    return this.prisma.$transaction(async (tx) => {
      const branch = input.branchId
        ? await tx.branch.findUnique({ where: { id: input.branchId } })
        : await tx.branch.findFirst({ where: { status: 'ACTIVE', ...(user.isSuperAdmin ? {} : { id: { in: user.branches.map((b) => b.id) } }) }, orderBy: { createdAt: 'asc' } });
      if (!branch) throw notFound('الفرع');
      assertBranchAccess(user, branch.id);
      if (await tx.device.findUnique({ where: { code: input.code } })) throw conflict('CODE_TAKEN', 'كود الجهاز مستخدم', { fields: { code: 'كود الجهاز مستخدم' } });
      const d = await tx.device.create({ data: { code: input.code, name: input.name, kind: 'CASHIER', branchId: branch.id } });
      await this.audit.record(tx, { ...ctx, branchId: branch.id }, { action: 'device.create', entityType: 'Device', entityId: d.id, after: input });
      return d;
    });
  }

  async devices(user: AuthUser) {
    const rows = await this.prisma.device.findMany({
      where: user.isSuperAdmin ? {} : { branchId: { in: user.branches.map((b) => b.id) } },
      orderBy: { code: 'asc' },
      include: { branch: { select: { code: true, nameAr: true } }, cashAccount: { select: { id: true, name: true, balance: true } }, shifts: { where: { status: 'OPEN' }, select: { id: true, number: true, openedById: true, openedAt: true } } },
    });
    return rows.map((d) => ({ ...d, cashAccount: d.cashAccount ? { ...d.cashAccount, balance: d.cashAccount.balance.toFixed(2) } : null, openShift: d.shifts[0] ?? null, shifts: undefined }));
  }

  async updateDevice(ctx: AuditContext, id: string, input: { name?: string; status?: 'ACTIVE' | 'INACTIVE' }) {
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.device.findUnique({ where: { id } });
      if (!before) throw notFound('الجهاز');
      if (input.status === 'INACTIVE' && (await tx.shift.count({ where: { deviceId: id, status: 'OPEN' } }))) throw conflict('SHIFT_OPEN', 'أغلق وردية الجهاز أولًا');
      const d = await tx.device.update({ where: { id }, data: input });
      await this.audit.record(tx, { ...ctx, branchId: d.branchId }, { action: 'device.update', entityType: 'Device', entityId: id, before, after: input });
      return d;
    });
  }

  async open(user: AuthUser, ctx: AuditContext, deviceId: string | undefined, input: { countedCash: string; notes?: string | null }) {
    return this.prisma.$transaction(async (tx) => {
      const device = await requireDevice(tx, user, deviceId);
      if (await tx.shift.findFirst({ where: { deviceId: device.id, status: { in: ['OPEN', 'CLOSING'] } } })) throw conflict('SHIFT_OPEN', 'يوجد وردية مفتوحة على هذا الجهاز');
      const box = await userCashBox(tx, user, device.branchId);
      // Lock the box: two devices opening for the same cashier at once must not both pass the check below.
      await tx.$queryRaw`SELECT id FROM financial_accounts WHERE id = ${box.id}::uuid FOR UPDATE`;
      const other = await tx.shift.findFirst({ where: { cashAccountId: box.id, status: { in: ['OPEN', 'CLOSING'] } }, include: { device: { select: { code: true } } } });
      if (other) throw conflict('SHIFT_OPEN', `عندك وردية مفتوحة على جهاز ${other.device.code} — اقفلها الأول`);
      const counted = D(toMoney(input.countedCash).toFixed(2));
      const number = (await branchDocument(tx, 'SHF', device.branch.code)).formatted;
      const shift = await tx.shift.create({
        data: {
          id: randomUUID(),
          number,
          branchId: device.branchId,
          deviceId: device.id,
          cashAccountId: box.id,
          openedById: user.id,
          openingFloat: counted,
          openingSystemCash: box.balance,
          notes: input.notes ?? null,
        },
      });
      // A drawer that does not match the system at opening is recorded right away (not hidden in the next close).
      await postCashDifference(tx, user, shift, counted.minus(box.balance), 'فرق عد الدرج عند فتح الوردية');
      await this.audit.record(tx, { ...ctx, branchId: device.branchId, deviceId: device.id }, {
        action: 'shift.open',
        entityType: 'Shift',
        entityId: shift.id,
        after: { number, counted: counted.toFixed(2), system: box.balance.toFixed(2) },
      });
      return this.summary(shift.id, tx);
    });
  }

  /** Live figures for the shift screen: sales by payment method, refunds, expected cash. */
  async summary(shiftId: string, db: Tx | PrismaService = this.prisma) {
    const s = await db.shift.findUnique({ where: { id: shiftId }, include: { cashAccount: { select: { name: true, balance: true } }, device: { select: { code: true, name: true } } } });
    if (!s) throw notFound('الوردية');
    const byMethod = await db.$queryRaw<{ methodId: string; nameAr: string; nameEn: string; kind: string; total: Prisma.Decimal; count: bigint }[]>`
      SELECT m.id AS "methodId", m."nameAr", m."nameEn", m.kind::text, SUM(p.amount) AS total, COUNT(DISTINCT p."invoiceId")::bigint AS count
      FROM payments p JOIN sales_invoices i ON i.id = p."invoiceId" JOIN payment_methods m ON m.id = p."methodId"
      WHERE i."shiftId" = ${shiftId}::uuid
      GROUP BY m.id ORDER BY m."sortOrder"`;
    const [sales] = await db.$queryRaw<{ invoices: bigint; total: Prisma.Decimal | null; discounts: Prisma.Decimal | null }[]>`
      SELECT COUNT(*)::bigint AS invoices, SUM("grandTotal") AS total, SUM("lineDiscountTotal" + "invoiceDiscountTotal") AS discounts
      FROM sales_invoices WHERE "shiftId" = ${shiftId}::uuid AND status IN ('POSTED', 'CANCELLED')`;
    const [refunds] = await db.$queryRaw<{ cash: Prisma.Decimal | null; total: Prisma.Decimal | null; count: bigint }[]>`
      SELECT SUM("cashRefund") FILTER (WHERE "refundAccountId" = ${s.cashAccountId}::uuid) AS cash, SUM("refundTotal") AS total, COUNT(*)::bigint AS count
      FROM returns WHERE "shiftId" = ${shiftId}::uuid`;
    const users = await db.user.findMany({ where: { id: { in: [s.openedById, s.closedById, s.approvedById].filter((x): x is string => !!x) } }, select: { id: true, displayName: true } });
    const name = (id: string | null) => users.find((u) => u.id === id)?.displayName ?? null;
    return {
      ...s,
      openedByName: name(s.openedById),
      closedByName: name(s.closedById),
      approvedByName: name(s.approvedById),
      cashAccount: { ...s.cashAccount, balance: s.cashAccount.balance.toFixed(2) },
      // While open: expected cash = what the system says is in this cashier's box right now.
      expectedNow: s.status === 'OPEN' ? s.cashAccount.balance.toFixed(2) : s.expectedCash?.toFixed(2) ?? null,
      sales: { invoices: Number(sales?.invoices ?? 0), total: (sales?.total ?? D(0)).toFixed(2), discounts: (sales?.discounts ?? D(0)).toFixed(2) },
      refunds: { count: Number(refunds?.count ?? 0), total: (refunds?.total ?? D(0)).toFixed(2), cash: (refunds?.cash ?? D(0)).toFixed(2) },
      byMethod: byMethod.map((m) => ({ ...m, total: m.total.toFixed(2), count: Number(m.count) })),
      // Non-cash methods to count at closing: live while open, as counted once closed.
      methods:
        s.status === 'OPEN' || !s.methodCounts
          ? (await nonCashExpected(db, shiftId)).map((m): MethodCount => ({ ...m, expected: m.expected.toFixed(2), counted: null, difference: null }))
          : (s.methodCounts as unknown as MethodCount[]),
    };
  }

  async current(user: AuthUser, deviceId: string | undefined) {
    const device = await requireDevice(this.prisma, user, deviceId);
    const open = await this.prisma.shift.findFirst({ where: { deviceId: device.id, status: 'OPEN' } });
    // Before a shift opens, the till shows the box the cash will go into: the signed-in cashier's own.
    const myBox = await this.prisma.financialAccount.findFirst({ where: { userId: user.id, branchId: device.branchId }, select: { id: true, name: true, balance: true } });
    return {
      device: { id: device.id, code: device.code, name: device.name, branchId: device.branchId, branchName: device.branch.nameAr },
      shift: open ? await this.summary(open.id) : null,
      myBox: myBox ? { ...myBox, balance: myBox.balance.toFixed(2) } : null,
    };
  }

  async close(user: AuthUser, ctx: AuditContext, shiftId: string, input: z.infer<typeof countSchema>) {
    return this.prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM shifts WHERE id = ${shiftId}::uuid FOR UPDATE`;
      if (!locked) throw notFound('الوردية');
      if (locked.status !== 'OPEN') throw conflict('SHIFT_CLOSED', 'الوردية مغلقة بالفعل');
      const shift = await tx.shift.findUniqueOrThrow({ where: { id: shiftId } });
      assertBranchAccess(user, shift.branchId);
      if (shift.openedById !== user.id && !user.permissions.has('shifts.approve')) throw new AppError('FORBIDDEN', 'الوردية مفتوحة بمستخدم آخر', HttpStatus.FORBIDDEN);
      // Lock the box so a sale on another tab cannot slip in between reading and closing.
      const [box] = await tx.$queryRaw<{ balance: Prisma.Decimal }[]>`SELECT balance FROM financial_accounts WHERE id = ${shift.cashAccountId}::uuid FOR UPDATE`;
      const expected = box!.balance;
      const counted = D(toMoney(input.countedCash).toFixed(2));
      const difference = counted.minus(expected);
      const journalEntryId = await postCashDifference(tx, user, shift, difference, difference.isNegative() ? 'عجز وردية' : 'زيادة وردية');
      // Wallet / InstaPay / card machines: what the cashier read off each, against what the shift took in it.
      // Kept for the shift review; the money sits in company accounts, so no entry is booked here.
      const given = new Map((input.methodCounts ?? []).map((c) => [c.methodId, c.counted]));
      const methodCounts = (await nonCashExpected(tx, shiftId)).map((m): MethodCount => {
        const c = given.get(m.methodId);
        const countedM = c === undefined ? null : D(toMoney(c).toFixed(2));
        return { ...m, expected: m.expected.toFixed(2), counted: countedM?.toFixed(2) ?? null, difference: countedM ? countedM.minus(m.expected).toFixed(2) : null };
      });
      await tx.shift.update({
        where: { id: shiftId },
        data: {
          status: 'CLOSED',
          expectedCash: expected,
          countedCash: counted,
          difference,
          methodCounts: methodCounts as unknown as Prisma.InputJsonValue,
          closedById: user.id,
          closedAt: new Date(),
          journalEntryId,
          notes: input.notes ?? shift.notes,
        },
      });
      await this.audit.record(tx, { ...ctx, branchId: shift.branchId, deviceId: shift.deviceId }, {
        action: 'shift.close',
        entityType: 'Shift',
        entityId: shiftId,
        after: { expected: expected.toFixed(2), counted: counted.toFixed(2), difference: difference.toFixed(2), methods: methodCounts.map((m) => ({ method: m.nameAr, expected: m.expected, counted: m.counted })) },
      });
      return this.summary(shiftId, tx);
    });
  }

  async approve(user: AuthUser, ctx: AuditContext, shiftId: string) {
    return this.prisma.$transaction(async (tx) => {
      const s = await tx.shift.findUnique({ where: { id: shiftId } });
      if (!s) throw notFound('الوردية');
      if (s.status !== 'CLOSED') throw conflict('SHIFT_STATE', 'أغلق الوردية قبل اعتمادها');
      if (s.approvedAt) throw conflict('SHIFT_STATE', 'الوردية معتمدة بالفعل');
      assertBranchAccess(user, s.branchId);
      await tx.shift.update({ where: { id: shiftId }, data: { approvedById: user.id, approvedAt: new Date() } });
      await this.audit.record(tx, { ...ctx, branchId: s.branchId }, { action: 'shift.approve', entityType: 'Shift', entityId: shiftId, after: { difference: s.difference?.toFixed(2) } });
      return this.summary(shiftId, tx);
    });
  }

  async list(user: AuthUser, f: { status?: string; deviceId?: string; page: number; pageSize: number }) {
    const where: Prisma.ShiftWhereInput = {
      ...(f.status === 'PENDING_APPROVAL' ? { status: 'CLOSED', approvedAt: null } : f.status ? { status: f.status as 'OPEN' | 'CLOSED' } : {}),
      ...(f.deviceId ? { deviceId: f.deviceId } : {}),
      ...(user.isSuperAdmin ? {} : { branchId: { in: user.branches.map((b) => b.id) } }),
      // Cashiers without approval rights only see their own shifts.
      ...(user.permissions.has('shifts.approve') ? {} : { openedById: user.id }),
    };
    const [total, rows] = await Promise.all([
      this.prisma.shift.count({ where }),
      this.prisma.shift.findMany({ where, orderBy: { openedAt: 'desc' }, skip: (f.page - 1) * f.pageSize, take: f.pageSize, include: { device: { select: { code: true, name: true } } } }),
    ]);
    const users = new Map(
      (await this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.flatMap((r) => [r.openedById, r.closedById]).filter((x): x is string => !!x))] } }, select: { id: true, displayName: true } })).map(
        (u) => [u.id, u.displayName],
      ),
    );
    return { total, page: f.page, pageSize: f.pageSize, items: rows.map((r) => ({ ...r, openedByName: users.get(r.openedById) ?? null, closedByName: r.closedById ? users.get(r.closedById) ?? null : null })) };
  }
}

const deviceSchema = z.object({ code: z.string().trim().regex(/^[A-Za-z0-9-]{1,20}$/, 'كود الجهاز: حروف إنجليزية وأرقام'), name: z.string().trim().min(2).max(60), branchId: z.string().uuid().optional() });
const countSchema = z.object({
  countedCash: moneyStr,
  notes: z.string().trim().max(300).optional().nullable(),
  /** Closing only: what each non-cash method (wallet, InstaPay, card machine) shows for the shift. */
  methodCounts: z.array(z.object({ methodId: z.string().uuid(), counted: moneyStr })).max(20).optional(),
});

@Controller()
export class ShiftsController {
  constructor(private readonly shifts: ShiftsService) {}

  @Get('devices')
  devices(@CurrentUser() user: AuthUser) {
    return this.shifts.devices(user);
  }

  @Post('devices')
  @RequirePermission('settings.manage')
  createDevice(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.shifts.createDevice(user, auditCtx(req), parse(deviceSchema, body));
  }

  @Patch('devices/:id')
  @RequirePermission('settings.manage')
  updateDevice(@Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.shifts.updateDevice(auditCtx(req), parse(uuid, id), parse(z.object({ name: z.string().trim().min(2).max(60).optional(), status: z.enum(['ACTIVE', 'INACTIVE']).optional() }), body));
  }

  @Get('shifts/current')
  @RequirePermission('shifts.manage')
  current(@CurrentUser() user: AuthUser, @Req() req: AppRequest) {
    return this.shifts.current(user, req.header(DEVICE_HEADER));
  }

  @Post('shifts/open')
  @RequirePermission('shifts.manage')
  open(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.shifts.open(user, { ...auditCtx(req), deviceId: req.header(DEVICE_HEADER) ?? null }, req.header(DEVICE_HEADER), parse(countSchema, body));
  }

  @Post('shifts/:id/close')
  @HttpCode(200)
  @RequirePermission('shifts.manage')
  close(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.shifts.close(user, auditCtx(req), parse(uuid, id), parse(countSchema, body));
  }

  @Post('shifts/:id/approve')
  @HttpCode(200)
  @RequirePermission('shifts.approve')
  approve(@CurrentUser() user: AuthUser, @Param('id') id: string, @Req() req: AppRequest) {
    return this.shifts.approve(user, auditCtx(req), parse(uuid, id));
  }

  @Get('shifts')
  @RequirePermission('shifts.manage')
  list(@CurrentUser() user: AuthUser, @Query() query: unknown) {
    const q = parse(
      z.object({
        status: z.enum(['OPEN', 'CLOSED', 'PENDING_APPROVAL']).optional(),
        deviceId: z.string().uuid().optional(),
        page: z.coerce.number().int().min(1).default(1),
        pageSize: z.coerce.number().int().min(1).max(100).default(25),
      }),
      query,
    );
    return this.shifts.list(user, q);
  }

  @Get('shifts/:id')
  @RequirePermission('shifts.manage')
  get(@Param('id') id: string) {
    return this.shifts.summary(parse(uuid, id));
  }
}
