import { randomInt } from 'node:crypto';
import { Body, Controller, Get, HttpStatus, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown, Param, Post, Query, Req } from '@nestjs/common';
import { Prisma, PurchaseVoucher } from '@prisma/client';
import { normalizeEgyptPhone } from '@saadawy/shared';
import { z } from 'zod';
import { AuditContext, AuditService } from '../audit/audit.service';
import { AppRequest, AuthUser } from '../auth/auth.types';
import { auditCtx, CurrentUser, RequirePermission } from '../auth/decorators';
import { AppError } from '../common/errors';
import { conflict, notFound, parse, uuid } from '../common/validation';
import { env } from '../config/env';
import { ACCOUNTS, cairoDate, postJournal } from '../finance/ledger';
import { PrismaService } from '../prisma/prisma.service';
import { OfflineError, type SiteVoucherStatus, type WebsiteAdapter } from '../sync/website.adapter';
import { WebsiteLink } from '../sync/website.link';

type Tx = Prisma.TransactionClient;
const D = (v: { toString(): string } | string | number) => new Prisma.Decimal(v.toString());

/**
 * Purchase vouchers (owner's rules, 2026-12-23):
 * • a voucher is active from the moment it is issued until its expiry day (inclusive, Cairo);
 * • it is used once only; whatever is not spent on that invoice is forfeited (never returned, never reusable);
 * • the till shows a customer's vouchers but only applies one when the cashier activates it;
 * • the code (SV-XXXX-XXXX) is the same in the shop and on the website, and it is used once anywhere: the website's
 *   database holds the deciding copy (the website cannot reach the shop's server). A till takes the voucher out of there
 *   before it sells with it; the website takes it in the same step that saves its order.
 *
 * Books: the value is owed to the customer (liability 2500) from issue until it is used, cancelled or expires.
 * A shop-issued voucher (gift / compensation) is an expense when issued; one issued on a return replaces money back.
 * Forfeited, expired or cancelled value leaves the liability as other income (a cancelled gift reverses its expense).
 */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I: read aloud or typed without mistakes
const newCode = () => {
  const part = () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  return `SV-${part()}-${part()}`;
};
export const normalizeVoucherCode = (raw: string) => {
  const s = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const body = s.startsWith('SV') ? s.slice(2) : s;
  return body.length === 8 ? `SV-${body.slice(0, 4)}-${body.slice(4)}` : raw.trim().toUpperCase();
};

const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'تاريخ غير صحيح')
  .refine((d) => {
    const t = Date.parse(`${d}T00:00:00Z`);
    return !Number.isNaN(t) && new Date(t).toISOString().startsWith(d);
  }, 'تاريخ غير صحيح');
const money = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d+(\.\d{1,2})?$/.test(v) && Number(v) > 0, 'القيمة يجب أن تكون أكبر من صفر');

export const voucherCustomerSchema = z.object({
  name: z.string().trim().min(2, 'اكتب اسم العميل').max(120),
  phone: z.string().trim().max(30).optional().nullable(),
});

export const issueVoucherSchema = z.object({
  customer: voucherCustomerSchema,
  amount: money,
  expiresAt: day,
  notes: z.string().trim().max(300).optional().nullable(),
});

export const listVouchersSchema = z.object({
  /** Code, customer name or phone. */
  q: z.string().trim().max(60).optional(),
  status: z.enum(['ACTIVE', 'USED', 'EXPIRED', 'CANCELLED']).optional(),
  source: z.enum(['RETURN', 'MANUAL']).optional(),
  from: day.optional(),
  to: day.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

const HOLD_FRESH_MS = 90_000;
const HOLD_LOST_MS = 120_000;
/** Where the value of a voucher that is not spent goes. */
const unspentAccount = (v: Pick<PurchaseVoucher, 'source'>) => (v.source === 'MANUAL' ? ACCOUNTS.VOUCHER_GIFTS : ACCOUNTS.OTHER_INCOME);

const todayCairo = () => cairoDate();
const isUsable = (v: Pick<PurchaseVoucher, 'status' | 'expiresAt'>) => v.status === 'ACTIVE' && v.expiresAt.getTime() >= todayCairo().getTime();

const usedOnInclude = {
  usedOn: { select: { id: true, number: true } },
  usedOnOrder: { select: { id: true, number: true } },
} as const;

export function presentVoucher(v: PurchaseVoucher & { usedOn?: { id: string; number: string | null } | null; usedOnOrder?: { id: string; number: string } | null }) {
  return {
    id: v.id,
    code: v.code,
    status: v.status,
    source: v.source,
    amount: v.amount.toFixed(2),
    customerId: v.customerId,
    customerName: v.customerName,
    customerPhone: v.customerPhone,
    issuedAt: v.issuedAt,
    expiresAt: v.expiresAt.toISOString().slice(0, 10),
    returnId: v.returnId,
    notes: v.notes,
    usedAt: v.usedAt,
    usedAmount: v.usedAmount?.toFixed(2) ?? null,
    forfeitedAmount: v.forfeitedAmount?.toFixed(2) ?? null,
    usedOn: v.usedOn ? { id: v.usedOn.id, number: v.usedOn.number } : null,
    usedOnOrder: v.usedOnOrder ? { id: v.usedOnOrder.id, number: v.usedOnOrder.number } : null,
    closedAt: v.closedAt,
    closeReason: v.closeReason,
  };
}

/** Customer record for a voucher: by phone (one customer per phone), created when new; a name alone stays a name. */
async function voucherCustomer(tx: Tx, c: z.infer<typeof voucherCustomerSchema>) {
  const phone = c.phone ? normalizeEgyptPhone(c.phone) : null;
  if (c.phone && !phone) throw new AppError('VALIDATION_FAILED', 'رقم الهاتف غير صحيح', HttpStatus.UNPROCESSABLE_ENTITY, { fields: { 'customer.phone': 'رقم الهاتف غير صحيح' } });
  if (!phone) return { id: null, name: c.name, phone: null };
  const existing = await tx.customer.findUnique({ where: { phone } });
  if (existing) return { id: existing.id, name: c.name || existing.name, phone };
  const { nextSequence } = await import('../common/sequences');
  const code = Number((await nextSequence(tx, 'CUSTOMER', { padding: 0, start: 1 })).value);
  const created = await tx.customer.create({ data: { code, name: c.name, phone } });
  return { id: created.id, name: c.name, phone };
}

@Injectable()
export class VouchersService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger('Vouchers');
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly link: WebsiteLink,
  ) {}

  // Expired vouchers leave the books once a day (and at start-up), so the liability shows only what is still owed.
  onApplicationBootstrap() {
    if (env().NODE_ENV === 'test' || env().DISABLE_JOBS) return;
    const run = () => this.expireDue().catch((e) => this.log.error(`expiry sweep failed: ${(e as Error).message}`));
    setTimeout(run, 20_000).unref();
    this.timer = setInterval(run, 6 * 3600_000);
    this.timer.unref();
  }
  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * Creates a voucher inside the caller's transaction. A return books the liability in its own journal (instead of
   * money back); a shop-issued voucher books it here against the free-vouchers expense.
   */
  async issueInTx(
    tx: Tx,
    ctx: AuditContext,
    input: { source: 'RETURN' | 'MANUAL'; amount: Prisma.Decimal; customer: z.infer<typeof voucherCustomerSchema>; expiresAt: string; returnId?: string; branchId: string | null; userId: string; notes?: string | null },
  ) {
    if (input.expiresAt < todayCairo().toISOString().slice(0, 10)) {
      throw new AppError('VALIDATION_FAILED', 'تاريخ انتهاء القسيمة لازم يكون النهارده أو بعده', HttpStatus.UNPROCESSABLE_ENTITY, { fields: { expiresAt: 'تاريخ انتهاء القسيمة لازم يكون النهارده أو بعده' } });
    }
    const customer = await voucherCustomer(tx, input.customer);
    const id = crypto.randomUUID();
    let code = newCode();
    for (let i = 0; i < 5 && (await tx.purchaseVoucher.findUnique({ where: { code }, select: { id: true } })); i++) code = newCode();
    const issueJournalId =
      input.source === 'MANUAL'
        ? await postJournal(tx, {
            branchId: input.branchId,
            refType: 'PURCHASE_VOUCHER',
            refId: id,
            memo: `قسيمة شراء ${code} — ${customer.name}`,
            createdById: input.userId,
            lines: [
              { account: ACCOUNTS.VOUCHER_GIFTS, debit: input.amount },
              { account: ACCOUNTS.PURCHASE_VOUCHERS, credit: input.amount },
            ],
          })
        : null;
    const v = await tx.purchaseVoucher.create({
      data: {
        id,
        code,
        source: input.source,
        amount: input.amount,
        customerId: customer.id,
        customerName: customer.name,
        customerPhone: customer.phone,
        expiresAt: new Date(`${input.expiresAt}T00:00:00Z`),
        returnId: input.returnId ?? null,
        branchId: input.branchId,
        createdById: input.userId,
        issueJournalId,
        notes: input.notes ?? null,
      },
    });
    await this.audit.record(tx, { ...ctx, branchId: input.branchId }, {
      action: 'voucher.issue',
      entityType: 'PurchaseVoucher',
      entityId: id,
      after: { code, amount: input.amount.toFixed(2), customer: customer.name, phone: customer.phone, expiresAt: input.expiresAt, source: input.source },
    });
    return v;
  }

  /**
   * Uses a voucher on an invoice being posted (called by the sale, same transaction). The row is locked, so the same
   * voucher can never pay two invoices, even at the same moment from two tills.
   */
  async useInTx(tx: Tx, rawCode: string, maxApplicable: Prisma.Decimal) {
    const code = normalizeVoucherCode(rawCode);
    const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM purchase_vouchers WHERE code = ${code} FOR UPDATE`;
    if (!row) throw new AppError('VOUCHER_NOT_FOUND', `مفيش قسيمة بالكود ${code}`, HttpStatus.NOT_FOUND);
    const v = await tx.purchaseVoucher.findUniqueOrThrow({ where: { id: row.id } });
    if (v.status === 'USED') throw conflict('VOUCHER_USED', `القسيمة ${code} اتستخدمت قبل كده`);
    if (v.status === 'CANCELLED') throw conflict('VOUCHER_CANCELLED', `القسيمة ${code} ملغاة`);
    if (!isUsable(v)) throw conflict('VOUCHER_EXPIRED', `القسيمة ${code} منتهية الصلاحية`);
    this.assertHeld(v);
    if (!maxApplicable.greaterThan(0)) throw conflict('VOUCHER_NOT_NEEDED', 'الفاتورة مش محتاجة قسيمة');
    const applied = v.amount.greaterThan(maxApplicable) ? maxApplicable : v.amount;
    return { voucher: v, applied, forfeited: v.amount.minus(applied) };
  }

  /** After the invoice row exists: the voucher becomes used (status, amounts) — called by the sale. */
  async markUsedInTx(tx: Tx, ctx: AuditContext, voucherId: string, invoice: { id: string; number: string; branchId: string }, applied: Prisma.Decimal, forfeited: Prisma.Decimal, userId: string) {
    const now = new Date();
    await tx.purchaseVoucher.update({
      where: { id: voucherId },
      data: { status: 'USED', usedAt: now, usedAmount: applied, forfeitedAmount: forfeited, closedAt: now, closedById: userId, closeReason: `استُخدمت في الفاتورة ${invoice.number}` },
    });
    await this.audit.record(tx, { ...ctx, branchId: invoice.branchId }, {
      action: 'voucher.use',
      entityType: 'PurchaseVoucher',
      entityId: voucherId,
      after: { invoice: invoice.number, applied: applied.toFixed(2), forfeited: forfeited.toFixed(2) },
    });
  }

  async issue(user: AuthUser, ctx: AuditContext, input: z.infer<typeof issueVoucherSchema>) {
    const branchId = user.branches[0]?.id ?? null;
    const v = await this.prisma.$transaction((tx) =>
      this.issueInTx(tx, ctx, { source: 'MANUAL', amount: D(input.amount), customer: input.customer, expiresAt: input.expiresAt, branchId, userId: user.id, notes: input.notes }),
    );
    return presentVoucher(v);
  }

  /** Cancel an active voucher (manager): it can no longer be used, and its value leaves the liability. */
  async cancel(user: AuthUser, ctx: AuditContext, id: string, reason: string) {
    const known = await this.prisma.purchaseVoucher.findUnique({ where: { id }, select: { code: true } });
    if (known) await this.holdOnWebsite(known.code);
    return this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM purchase_vouchers WHERE id = ${id}::uuid FOR UPDATE`;
      if (!row) throw notFound('القسيمة');
      const v = await tx.purchaseVoucher.findUniqueOrThrow({ where: { id } });
      if (v.status !== 'ACTIVE') throw conflict('VOUCHER_STATE', 'القسيمة مش فعالة — مينفعش تتلغي');
      this.assertHeld(v);
      const closeJournalId = await postJournal(tx, {
        branchId: v.branchId,
        refType: 'PURCHASE_VOUCHER',
        refId: v.id,
        memo: `إلغاء قسيمة ${v.code} — ${reason}`,
        createdById: user.id,
        lines: [
          { account: ACCOUNTS.PURCHASE_VOUCHERS, debit: v.amount },
          { account: v.source === 'MANUAL' ? ACCOUNTS.VOUCHER_GIFTS : ACCOUNTS.OTHER_INCOME, credit: v.amount },
        ],
      });
      const updated = await tx.purchaseVoucher.update({ where: { id }, data: { status: 'CANCELLED', closedAt: new Date(), closedById: user.id, closeReason: reason, closeJournalId } });
      await this.audit.record(tx, { ...ctx, branchId: v.branchId }, { action: 'voucher.cancel', entityType: 'PurchaseVoucher', entityId: id, before: { status: 'ACTIVE' }, after: { status: 'CANCELLED', code: v.code, amount: v.amount.toFixed(2) }, reason });
      return presentVoucher(updated);
    });
  }

  /** Active vouchers past their last day become expired; their value leaves the liability as other income. */
  async expireDue() {
    const today = todayCairo();
    const due = await this.prisma.purchaseVoucher.findMany({ where: { status: 'ACTIVE', expiresAt: { lt: today } }, select: { id: true } });
    for (const { id } of due) {
      await this.prisma.$transaction(async (tx) => {
        const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM purchase_vouchers WHERE id = ${id}::uuid AND status = 'ACTIVE' FOR UPDATE`;
        if (!row) return;
        const v = await tx.purchaseVoucher.findUniqueOrThrow({ where: { id } });
        const system = await tx.user.findFirst({ where: { roles: { some: { role: { key: 'SUPER_ADMIN' } } } }, select: { id: true }, orderBy: { createdAt: 'asc' } });
        const closeJournalId = await postJournal(tx, {
          branchId: v.branchId,
          refType: 'PURCHASE_VOUCHER',
          refId: v.id,
          memo: `انتهاء صلاحية قسيمة ${v.code}`,
          createdById: system?.id ?? v.createdById,
          lines: [
            { account: ACCOUNTS.PURCHASE_VOUCHERS, debit: v.amount },
            { account: ACCOUNTS.OTHER_INCOME, credit: v.amount },
          ],
        });
        await tx.purchaseVoucher.update({ where: { id }, data: { status: 'EXPIRED', closedAt: new Date(), closeReason: 'انتهت الصلاحية', closeJournalId } });
        await this.audit.record(tx, { userId: null, branchId: v.branchId }, { action: 'voucher.expire', entityType: 'PurchaseVoucher', entityId: id, after: { code: v.code, amount: v.amount.toFixed(2) } });
      });
    }
    return due.length;
  }

  async list(f: z.infer<typeof listVouchersSchema>) {
    await this.expireDue();
    const q = f.q?.trim();
    const phone = q ? normalizeEgyptPhone(q) : null;
    const where: Prisma.PurchaseVoucherWhereInput = {
      ...(f.status ? { status: f.status } : {}),
      ...(f.source ? { source: f.source } : {}),
      ...(f.from || f.to
        ? { issuedAt: { ...(f.from ? { gte: new Date(`${f.from}T00:00:00+02:00`) } : {}), ...(f.to ? { lt: new Date(Date.parse(`${f.to}T00:00:00+02:00`) + 86_400_000) } : {}) } }
        : {}),
      ...(q
        ? {
            OR: [
              { code: { contains: normalizeVoucherCode(q), mode: 'insensitive' } },
              { code: { contains: q, mode: 'insensitive' } },
              { customerName: { contains: q, mode: 'insensitive' } },
              { customerPhone: { contains: phone ?? q } },
            ],
          }
        : {}),
    };
    const [total, rows, sums] = await Promise.all([
      this.prisma.purchaseVoucher.count({ where }),
      this.prisma.purchaseVoucher.findMany({ where, orderBy: { issuedAt: 'desc' }, skip: (f.page - 1) * f.pageSize, take: f.pageSize, include: usedOnInclude }),
      this.prisma.purchaseVoucher.groupBy({ by: ['status'], where, _sum: { amount: true }, _count: true }),
    ]);
    return {
      total,
      page: f.page,
      pageSize: f.pageSize,
      byStatus: sums.map((s) => ({ status: s.status, count: s._count, amount: (s._sum.amount ?? D(0)).toFixed(2) })),
      items: rows.map(presentVoucher),
    };
  }

  /** For the till: a customer's vouchers that can be used today (shown, never applied until the cashier activates one). */
  async availableFor(phoneOrCustomer: { phone?: string; customerId?: string }) {
    await this.expireDue();
    const phone = phoneOrCustomer.phone ? normalizeEgyptPhone(phoneOrCustomer.phone) : null;
    if (!phone && !phoneOrCustomer.customerId) return [];
    const rows = await this.prisma.purchaseVoucher.findMany({
      where: { status: 'ACTIVE', expiresAt: { gte: todayCairo() }, OR: [...(phone ? [{ customerPhone: phone }] : []), ...(phoneOrCustomer.customerId ? [{ customerId: phoneOrCustomer.customerId }] : [])] },
      orderBy: { expiresAt: 'asc' },
    });
    return rows.map(presentVoucher);
  }

  // ───────────────────────── the website (step 7) ─────────────────────────

  /**
   * Takes a voucher out of the website before the shop uses or cancels it, so the two can never both spend it. A voucher
   * the website has never seen needs nothing. If the shop then does not go through with it, the sync cycle gives it back.
   */
  async holdOnWebsite(rawCode: string) {
    const site = this.link.quick;
    const v = await this.prisma.purchaseVoucher.findUnique({ where: { code: normalizeVoucherCode(rawCode) } });
    // Anything else that is wrong with it is reported by the sale itself.
    if (!v || v.status !== 'ACTIVE' || !v.websiteState || !site) return;
    const mark = (websiteState: string) => this.prisma.purchaseVoucher.updateMany({ where: { id: v.id, status: 'ACTIVE' }, data: { websiteState, websiteHeldAt: websiteState === 'held' ? new Date() : null } });
    let found: SiteVoucherStatus | null = null;
    try {
      if (v.websiteState === 'release') await this.releaseOnWebsite(site, v);
      await mark('held');
      for (let i = 0; i < 3; i++) {
        if (await site.moveVoucher(v.code, ['active', 'held'], { status: 'held' })) return;
        found = (await site.getVoucher(v.code))?.status ?? null;
        if (found) break;
        // Its first trip to the website never arrived: put it there already taken.
        if (await site.addVoucher({ ...this.siteRow(v), status: 'held' })) return;
      }
    } catch (e) {
      this.log.warn(`voucher ${v.code} could not be checked on the website: ${(e as Error).message}`);
      throw new AppError('VOUCHER_WEBSITE_OFFLINE', `الموقع مش متاح دلوقتي، ومش هينفع نتأكد إن القسيمة ${v.code} ما اتستخدمتش عليه. جرّب تاني لما النت يرجع، أو كمّل من غيرها`, HttpStatus.SERVICE_UNAVAILABLE);
    }
    await mark('active');
    throw found === 'used'
      ? conflict('VOUCHER_USED', `القسيمة ${v.code} اتستخدمت قبل كده على الموقع`)
      : conflict('VOUCHER_STATE', `القسيمة ${v.code} مش فعالة على الموقع`);
  }

  /** Inside the sale, row locked: a voucher the website knows must have just been taken out of it. */
  private assertHeld(v: PurchaseVoucher) {
    if (!v.websiteState || !this.link.adapter) return;
    if (v.websiteState !== 'held' || !v.websiteHeldAt || Date.now() - v.websiteHeldAt.getTime() > HOLD_FRESH_MS) {
      throw conflict('VOUCHER_BUSY', `القسيمة ${v.code} بتتحدّث مع الموقع، جرّب تاني`);
    }
  }

  private siteRow(v: PurchaseVoucher) {
    return { code: v.code, amount: Number(v.amount), expires_on: v.expiresAt.toISOString().slice(0, 10), status: 'active' as const };
  }

  private releaseOnWebsite(site: WebsiteAdapter, v: PurchaseVoucher) {
    return site.moveVoucher(v.code, ['used'], { status: 'active', used_in: null, order_number: null }, v.websiteOrder ?? undefined);
  }

  /**
   * Brings the website's copies in line with the shop (one step of the sync cycle). It compares states instead of queueing
   * events, so switching it on, or a long time offline, needs nothing special: whatever differs is sent.
   */
  async syncWebsite(site: WebsiteAdapter) {
    await this.expireDue();
    const due = await this.prisma.purchaseVoucher.findMany({
      where: {
        OR: [
          { status: 'ACTIVE', OR: [{ websiteState: null }, { websiteState: { in: ['sending', 'release'] } }, { websiteState: 'held', websiteHeldAt: { lt: new Date(Date.now() - HOLD_LOST_MS) } }] },
          { status: { not: 'ACTIVE' }, websiteState: { in: ['sending', 'active', 'held', 'release'] } },
        ],
      },
      orderBy: { issuedAt: 'asc' },
      take: 200,
      include: usedOnInclude,
    });
    if (!due.length) return 0;
    await site.checkVouchers();
    let failure: Error | null = null;
    let sent = 0;
    for (const v of due) {
      // Every local step re-checks the state it started from: a till may take the voucher at any moment.
      const from = { id: v.id, status: v.status, websiteState: v.websiteState, websiteHeldAt: v.websiteHeldAt };
      const mark = (where: Prisma.PurchaseVoucherWhereInput, websiteState: string) => this.prisma.purchaseVoucher.updateMany({ where, data: { websiteState, websiteHeldAt: null } });
      try {
        if (v.websiteState === 'release') await this.releaseOnWebsite(site, v);
        if (v.status === 'ACTIVE') {
          // Said before it is sent: from here on a till must ask the website first, even if the answer gets lost.
          if (!(await mark(from, 'sending')).count) continue;
          if (v.websiteState === 'held') await site.moveVoucher(v.code, ['held'], { status: 'active' });
          await site.addVoucher(this.siteRow(v));
          await mark({ id: v.id, websiteState: 'sending' }, 'active');
        } else {
          const status = v.status === 'USED' ? 'used' : v.status === 'EXPIRED' ? 'expired' : 'cancelled';
          await site.moveVoucher(v.code, ['active', 'held'], { status, ...(status === 'used' ? { used_in: 'shop' as const, invoice_number: v.usedOn?.number ?? null } : {}) });
          await mark(from, 'closed');
        }
        sent++;
      } catch (e) {
        if (e instanceof OfflineError) throw e;
        failure ??= e as Error; // one bad voucher does not hold up the others
      }
    }
    if (failure) throw failure;
    return sent;
  }

  /**
   * The website took this voucher for one of its orders (import, same transaction): its value moves from "owed on
   * vouchers" to the order's deposit, so delivery collects only the rest. Returns why not, when it cannot.
   */
  async useForOrderInTx(tx: Tx, ctx: AuditContext, rawCode: string, amount: Prisma.Decimal, order: { id: string; number: string; externalOrderId: string; branchId: string; customerId: string; userId: string }) {
    const code = normalizeVoucherCode(rawCode);
    const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM purchase_vouchers WHERE code = ${code} FOR UPDATE`;
    if (!row) return { reason: `القسيمة ${code} مش موجودة في السيستم` };
    const v = await tx.purchaseVoucher.findUniqueOrThrow({ where: { id: row.id } });
    // Expired here is fine: the website checked the date when the customer ordered; the news arrived after the last day.
    if (v.status === 'USED') return { reason: `القسيمة ${code} مستخدمة قبل كده في المحل` };
    if (v.status === 'CANCELLED') return { reason: `القسيمة ${code} ملغاة` };
    const applied = amount.greaterThan(v.amount) ? v.amount : amount;
    const forfeited = v.amount.minus(applied);
    await postJournal(tx, {
      branchId: order.branchId,
      refType: 'SHIPPING_ORDER',
      refId: order.id,
      memo: `قسيمة ${code} على ${order.number} (${order.externalOrderId})`,
      createdById: order.userId,
      lines: [
        { account: v.status === 'EXPIRED' ? ACCOUNTS.OTHER_INCOME : ACCOUNTS.PURCHASE_VOUCHERS, debit: v.amount },
        { account: ACCOUNTS.CUSTOMER_DEPOSITS, credit: applied, customerId: order.customerId },
        { account: unspentAccount(v), credit: forfeited },
      ],
    });
    const now = new Date();
    await tx.purchaseVoucher.update({
      where: { id: v.id },
      data: { status: 'USED', usedAt: now, usedAmount: applied, forfeitedAmount: forfeited, closedAt: now, closedById: null, closeReason: `استُخدمت على الموقع في ${order.externalOrderId}`, websiteState: 'closed', websiteHeldAt: null, websiteOrder: order.externalOrderId },
    });
    await this.audit.record(tx, { ...ctx, branchId: order.branchId }, { action: 'voucher.use', entityType: 'PurchaseVoucher', entityId: v.id, after: { code, order: order.number, website: order.externalOrderId, applied: applied.toFixed(2), forfeited: forfeited.toFixed(2) } });
    return { voucherId: v.id, applied };
  }

  /** The order never reached the customer (cancelled, refused, came back whole): its voucher is usable again, in full. */
  async releaseFromOrderInTx(tx: Tx, ctx: AuditContext, order: { id: string; number: string; branchId: string; customerId: string | null; voucherId: string | null; voucherApplied: Prisma.Decimal }, userId: string) {
    if (!order.voucherId) return;
    await tx.$queryRaw`SELECT id FROM purchase_vouchers WHERE id = ${order.voucherId}::uuid FOR UPDATE`;
    const v = await tx.purchaseVoucher.findUniqueOrThrow({ where: { id: order.voucherId } });
    await postJournal(tx, {
      branchId: order.branchId,
      refType: 'SHIPPING_ORDER',
      refId: order.id,
      memo: `رجوع قسيمة ${v.code} من ${order.number}`,
      createdById: userId,
      lines: [
        { account: ACCOUNTS.CUSTOMER_DEPOSITS, debit: order.voucherApplied, customerId: order.customerId ?? undefined },
        { account: unspentAccount(v), debit: v.amount.minus(order.voucherApplied) },
        { account: ACCOUNTS.PURCHASE_VOUCHERS, credit: v.amount },
      ],
    });
    await tx.purchaseVoucher.update({
      where: { id: v.id },
      data: { status: 'ACTIVE', usedAt: null, usedAmount: null, forfeitedAmount: null, closedAt: null, closedById: null, closeReason: null, closeJournalId: null, websiteState: 'release' },
    });
    await this.audit.record(tx, { ...ctx, branchId: order.branchId }, { action: 'voucher.release', entityType: 'PurchaseVoucher', entityId: v.id, after: { code: v.code, order: order.number, amount: v.amount.toFixed(2) } });
  }

  /** Look a code up (the till, before activating). */
  async byCode(rawCode: string) {
    await this.expireDue();
    const v = await this.prisma.purchaseVoucher.findUnique({ where: { code: normalizeVoucherCode(rawCode) }, include: usedOnInclude });
    if (!v) throw new AppError('VOUCHER_NOT_FOUND', 'مفيش قسيمة بالكود ده', HttpStatus.NOT_FOUND);
    return { ...presentVoucher(v), usable: isUsable(v) };
  }
}

@Controller('vouchers')
export class VouchersController {
  constructor(private readonly vouchers: VouchersService) {}

  @Get()
  @RequirePermission('sales.invoice.view')
  list(@Query() query: unknown) {
    return this.vouchers.list(parse(listVouchersSchema, query));
  }

  @Get('available')
  @RequirePermission('sales.invoice.create')
  available(@Query() query: unknown) {
    const q = parse(z.object({ phone: z.string().trim().max(30).optional(), customerId: z.string().uuid().optional() }), query);
    return this.vouchers.availableFor(q);
  }

  @Get('code/:code')
  @RequirePermission('sales.invoice.create')
  byCode(@Param('code') code: string) {
    return this.vouchers.byCode(parse(z.string().trim().min(4).max(20), code));
  }

  @Post()
  @RequirePermission('sales.voucher.manage')
  issue(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.vouchers.issue(user, auditCtx(req), parse(issueVoucherSchema, body));
  }

  @Post(':id/cancel')
  @RequirePermission('sales.voucher.manage')
  cancel(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.vouchers.cancel(user, auditCtx(req), parse(uuid, id), parse(z.object({ reason: z.string().trim().min(3, 'اكتب سبب الإلغاء').max(300) }), body).reason);
  }
}
