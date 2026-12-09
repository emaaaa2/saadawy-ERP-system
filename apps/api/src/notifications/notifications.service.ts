import { Body, Controller, Get, HttpCode, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown, Param, Post, Put, Query, Req } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ALL_PERMISSIONS, type PermissionKey } from '@saadawy/shared';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import type { AppRequest, AuthUser } from '../auth/auth.types';
import { auditCtx, CurrentUser, RequirePermission } from '../auth/decorators';
import { env } from '../config/env';
import { maintenance, SYSTEM_ACTOR } from '../common/system';
import { notFound, parse, uuid } from '../common/validation';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { NOTIFICATION_TYPES, TYPE_BY_KEY, type NotificationTypeDef } from './notification.types';

type Tx = Prisma.TransactionClient;
const TZ = 'Africa/Cairo';
const SCAN_LOCK_KEY = 7_340_015;
const egp = (v: Prisma.Decimal | number | string) => `${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ج.م`;
const egpEn = (v: Prisma.Decimal | number | string) => `EGP ${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export interface Alert {
  /** Subject key inside the type, e.g. `<productId>:<branchId>`; the stored dedupe key is `<TYPE>:<key>`. */
  key: string;
  titleAr: string;
  titleEn: string;
  severity?: 'INFO' | 'WARNING' | 'CRITICAL';
  link?: string | null;
  data?: Record<string, unknown>;
  refType?: string | null;
  refId?: string | null;
  branchId?: string | null;
}

export interface Rule {
  type: string;
  enabled: boolean;
  roleKeys: string[];
  userIds: string[];
  config: Record<string, number>;
}

interface Candidate {
  id: string;
  isSuper: boolean;
  roleKeys: Set<string>;
  permissions: Set<string>;
  branchIds: Set<string>;
}

const ruleSchema = z.object({
  enabled: z.boolean(),
  roleKeys: z.array(z.string().max(50)).max(50),
  userIds: z.array(uuid).max(200),
  config: z.record(z.number()).default({}),
});

const listSchema = z.object({
  status: z.enum(['unread', 'open', 'all']).default('open'),
  type: z.string().max(60).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  before: z.coerce.date().optional(),
});

@Injectable()
export class NotificationsService {
  private readonly log = new Logger('Notifications');

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
  ) {}

  // ───────────────────────── rules ─────────────────────────

  async rules(tx?: Tx): Promise<Rule[]> {
    const rows = await (tx ?? this.prisma).notificationRule.findMany();
    const byType = new Map(rows.map((r) => [r.type, r]));
    return NOTIFICATION_TYPES.map((def) => this.merge(def, byType.get(def.type)));
  }

  private merge(def: NotificationTypeDef, row?: { enabled: boolean; roleKeys: string[]; userIds: string[]; config: Prisma.JsonValue | null }): Rule {
    if (!row) return { type: def.type, enabled: true, roleKeys: def.defaultRoles, userIds: [], config: def.defaultConfig };
    const cfg = def.config.safeParse({ ...def.defaultConfig, ...((row.config as object | null) ?? {}) });
    return { type: def.type, enabled: row.enabled, roleKeys: row.roleKeys, userIds: row.userIds, config: cfg.success ? cfg.data : def.defaultConfig };
  }

  async rule(type: string, tx?: Tx): Promise<Rule> {
    const def = TYPE_BY_KEY.get(type);
    if (!def) throw new Error(`Unknown notification type ${type}`);
    return this.merge(def, (await (tx ?? this.prisma).notificationRule.findUnique({ where: { type } })) ?? undefined);
  }

  async setRule(type: string, body: unknown, req: AppRequest) {
    const def = TYPE_BY_KEY.get(type);
    if (!def) throw notFound('نوع التنبيه');
    const input = parse(ruleSchema, body);
    const config = parse(def.config, { ...def.defaultConfig, ...input.config });
    const before = await this.rule(type);
    await this.prisma.$transaction(async (tx) => {
      await tx.notificationRule.upsert({
        where: { type },
        create: { type, enabled: input.enabled, roleKeys: input.roleKeys, userIds: input.userIds, config },
        update: { enabled: input.enabled, roleKeys: input.roleKeys, userIds: input.userIds, config },
      });
      // A switched-off alert stops bothering anyone right away.
      if (!input.enabled) await tx.notification.updateMany({ where: { type, resolvedAt: null }, data: { resolvedAt: new Date() } });
      await this.audit.record(tx, auditCtx(req), { action: 'notification_rule.update', entityType: 'NotificationRule', entityId: type, before, after: { ...input, config } });
    });
    return this.rule(type);
  }

  // ───────────────────────── recipients ─────────────────────────

  /** Active users with their effective permissions and branches (same rules as the session). */
  private async candidates(tx: Tx): Promise<Candidate[]> {
    const users = await tx.user.findMany({
      where: { status: 'ACTIVE' },
      select: {
        id: true,
        roles: { select: { role: { select: { key: true, permissions: { select: { permissionKey: true } } } } } },
        permissionOverrides: { select: { permissionKey: true, granted: true } },
        branches: { select: { branchId: true } },
      },
    });
    return users.map((u) => {
      const isSuper = u.roles.some((r) => r.role.key === 'SUPER_ADMIN');
      const permissions = new Set<string>(isSuper ? ALL_PERMISSIONS : u.roles.flatMap((r) => r.role.permissions.map((p) => p.permissionKey)));
      for (const o of u.permissionOverrides) {
        if (o.granted) permissions.add(o.permissionKey);
        else if (!isSuper) permissions.delete(o.permissionKey);
      }
      return { id: u.id, isSuper, roleKeys: new Set(u.roles.map((r) => r.role.key)), permissions, branchIds: new Set(u.branches.map((b) => b.branchId)) };
    });
  }

  /** Chosen by the rule (roles or named users) AND allowed to see the subject (permission + branch). */
  private recipients(def: NotificationTypeDef, rule: Rule, branchId: string | null | undefined, people: Candidate[]) {
    const named = new Set(rule.userIds);
    return people
      .filter((u) => named.has(u.id) || [...u.roleKeys].some((k) => rule.roleKeys.includes(k)))
      .filter((u) => def.permissions.some((p) => u.permissions.has(p as PermissionKey)))
      .filter((u) => !branchId || u.isSuper || u.branchIds.has(branchId))
      .map((u) => u.id);
  }

  // ───────────────────────── raise / resolve ─────────────────────────

  /**
   * One row per subject (dedupe key), guarded by a per-key advisory lock so two raisers can never insert twice.
   * • new subject → row + recipients;
   * • "state" alert still open → content refreshed silently (no new ping, count unchanged);
   * • event repeated, or a closed alert coming back → same row reopened, count + 1, unread again for everyone.
   */
  async raise(tx: Tx, type: string, alert: Alert, opts: { rule?: Rule; people?: Candidate[]; scanning?: boolean } = {}) {
    const def = TYPE_BY_KEY.get(type);
    if (!def) throw new Error(`Unknown notification type ${type}`);
    const rule = opts.rule ?? (await this.rule(type, tx));
    if (!rule.enabled) return null;
    const dedupeKey = `${type}:${alert.key}`;
    // The scanner already holds the scan lock and is the only writer of "state" keys.
    if (!opts.scanning) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${dedupeKey}))`;
    const body = { link: alert.link ?? null, ...(alert.data ?? {}) } as Prisma.InputJsonValue;
    const content = {
      severity: alert.severity ?? def.severity,
      titleAr: alert.titleAr,
      titleEn: alert.titleEn,
      body,
      refType: alert.refType ?? null,
      refId: alert.refId ?? null,
      branchId: alert.branchId ?? null,
    };
    const existing = await tx.notification.findUnique({ where: { dedupeKey } });
    if (existing && def.kind === 'state' && !existing.resolvedAt) {
      const same = existing.titleAr === content.titleAr && existing.titleEn === content.titleEn && existing.severity === content.severity && existing.branchId === content.branchId;
      if (!same) await tx.notification.update({ where: { id: existing.id }, data: content });
      return { id: existing.id, outcome: 'refreshed' as const };
    }
    const people = opts.people ?? (await this.candidates(tx));
    const userIds = this.recipients(def, rule, alert.branchId, people);
    const now = new Date();
    const row = existing
      ? await tx.notification.update({ where: { id: existing.id }, data: { ...content, occurrences: { increment: 1 }, lastOccurredAt: now, resolvedAt: null } })
      : await tx.notification.create({ data: { type, dedupeKey, ...content, createdAt: now, lastOccurredAt: now } });
    if (existing) await tx.notificationRecipient.updateMany({ where: { notificationId: row.id }, data: { readAt: null } });
    if (userIds.length) await tx.notificationRecipient.createMany({ data: userIds.map((userId) => ({ notificationId: row.id, userId })), skipDuplicates: true });
    return { id: row.id, outcome: existing ? ('repeated' as const) : ('created' as const) };
  }

  /** Raised from inside another feature's transaction; an alert must never break the business action. */
  async raiseSafe(tx: Tx, type: string, alert: Alert) {
    try {
      await tx.$executeRaw`SAVEPOINT notify`;
      await this.raise(tx, type, alert);
      await tx.$executeRaw`RELEASE SAVEPOINT notify`;
    } catch (e) {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT notify`.catch(() => undefined);
      this.log.error(`raise ${type} failed: ${(e as Error).message}`);
    }
  }

  // ───────────────────────── scanner ─────────────────────────

  /**
   * Re-derives every "state" alert from the data: raises what is true now and closes what is no longer true.
   * Runs every few minutes and on demand; the scan lock keeps two scans from overlapping.
   */
  async scan() {
    return this.prisma.$transaction(
      async (tx) => {
        const [{ locked }] = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(${SCAN_LOCK_KEY}) AS locked`;
        if (!locked) return { skipped: true, raised: 0, resolved: 0 };
        const rules = new Map((await this.rules(tx)).map((r) => [r.type, r]));
        const people = await this.candidates(tx);
        let raised = 0;
        let resolved = 0;
        for (const def of NOTIFICATION_TYPES.filter((d) => d.kind === 'state')) {
          const rule = rules.get(def.type)!;
          const alerts = rule.enabled ? await this.detect(tx, def.type, rule.config) : [];
          const keep = alerts.map((a) => `${def.type}:${a.key}`);
          for (const a of alerts) {
            const r = await this.raise(tx, def.type, a, { rule, people, scanning: true });
            if (r && r.outcome !== 'refreshed') raised++;
          }
          const closed = await tx.notification.updateMany({
            where: { type: def.type, resolvedAt: null, ...(keep.length ? { dedupeKey: { notIn: keep } } : {}) },
            data: { resolvedAt: new Date() },
          });
          resolved += closed.count;
        }
        return { skipped: false, raised, resolved };
      },
      { timeout: 120_000, isolationLevel: 'ReadCommitted' },
    );
  }

  private async detect(tx: Tx, type: string, cfg: Record<string, number>): Promise<Alert[]> {
    switch (type) {
      case 'LOW_STOCK':
      case 'OUT_OF_STOCK': {
        const rows = await tx.$queryRaw<{ pid: string; code: number; name: string; bid: string; bname: string; min: number; avail: bigint }[]>`
          SELECT * FROM (
            SELECT p.id AS pid, p.code, p."nameAr" AS name, br.id AS bid, br."nameAr" AS bname, p."minStock" AS min,
              COALESCE((SELECT SUM(b."onHand" - b.reserved) FROM inventory_balances b
                JOIN storage_locations l ON l.id = b."locationId" AND l.condition = 'SELLABLE' AND l."branchId" = br.id
                JOIN product_variants v ON v.id = b."variantId" WHERE v."productId" = p.id), 0)::bigint AS avail
            FROM products p CROSS JOIN branches br
            WHERE p.status = 'ACTIVE' AND p."minStock" > 0 AND br.status = 'ACTIVE'
          ) x WHERE x.avail <= x.min`;
        const out = type === 'OUT_OF_STOCK';
        return rows
          .filter((r) => (Number(r.avail) <= 0) === out)
          .map((r) => {
            const avail = Math.max(0, Number(r.avail));
            return {
              key: `${r.pid}:${r.bid}`,
              titleAr: out ? `نفد المخزون: ${r.name} (${r.code}) — ${r.bname}` : `مخزون منخفض: ${r.name} (${r.code}) — المتاح ${avail} وحد الطلب ${r.min}`,
              titleEn: out ? `Out of stock: ${r.name} (${r.code}) — ${r.bname}` : `Low stock: ${r.name} (${r.code}) — ${avail} left, reorder level ${r.min}`,
              link: `/products/${r.pid}`,
              data: { available: avail, minStock: r.min },
              refType: 'Product',
              refId: r.pid,
              branchId: r.bid,
            };
          });
      }
      case 'EXPIRY_SOON':
      case 'EXPIRED_STOCK': {
        const days = await this.settings.get('product.expiryWarningDays', tx);
        const expired = type === 'EXPIRED_STOCK';
        const rows = await tx.$queryRaw<{ id: string; pid: string; name: string; batch: string; exp: Date; bid: string; q: bigint; left: number }[]>`
          SELECT bt.id, p.id AS pid, p."nameAr" AS name, bt."batchNumber" AS batch, bt."expiryDate" AS exp, l."branchId" AS bid, SUM(bb."onHand")::bigint AS q,
            (bt."expiryDate" - (now() AT TIME ZONE ${TZ})::date)::int AS left
          FROM batches bt JOIN batch_balances bb ON bb."batchId" = bt.id
          JOIN storage_locations l ON l.id = bb."locationId" AND l.condition = 'SELLABLE'
          JOIN product_variants v ON v.id = bt."variantId" JOIN products p ON p.id = v."productId"
          WHERE bb."onHand" > 0 AND bt."expiryDate" IS NOT NULL
            AND ${expired ? Prisma.sql`bt."expiryDate" < (now() AT TIME ZONE ${TZ})::date` : Prisma.sql`bt."expiryDate" >= (now() AT TIME ZONE ${TZ})::date AND bt."expiryDate" <= (now() AT TIME ZONE ${TZ})::date + ${days}::int`}
          GROUP BY bt.id, p.id, l."branchId"`;
        return rows.map((r) => {
          const date = r.exp.toISOString().slice(0, 10);
          return {
            key: `${r.id}:${r.bid}`,
            titleAr: expired
              ? `منتهي الصلاحية في مخزن البيع: ${r.name} — تشغيلة ${r.batch} (${Number(r.q)} قطعة، انتهت ${date})`
              : `صلاحية قريبة: ${r.name} — تشغيلة ${r.batch} تنتهي ${date} (بعد ${r.left} يوم، ${Number(r.q)} قطعة)`,
            titleEn: expired
              ? `Expired stock still sellable: ${r.name} — batch ${r.batch} (${Number(r.q)} units, expired ${date})`
              : `Expiring: ${r.name} — batch ${r.batch} on ${date} (${r.left} days, ${Number(r.q)} units)`,
            link: `/products/${r.pid}`,
            data: { batch: r.batch, expiryDate: date, quantity: Number(r.q) },
            refType: 'Batch',
            refId: r.id,
            branchId: r.bid,
          };
        });
      }
      case 'NEW_ORDER': {
        const rows = await tx.shippingOrder.findMany({
          // Website orders are reserved automatically on arrival: still news until someone starts preparing them.
          where: { OR: [{ status: 'NEW' }, { status: 'CONFIRMED', source: 'WEBSITE', createdById: SYSTEM_ACTOR }] },
          select: { id: true, number: true, customerName: true, governorate: true, grandTotal: true, source: true, branchId: true },
          orderBy: { createdAt: 'asc' },
        });
        return rows.map((o) => ({
          key: o.id,
          titleAr: `أوردر جديد ${o.number} — ${o.customerName} (${o.governorate}) بإجمالي ${egp(o.grandTotal)}`,
          titleEn: `New order ${o.number} — ${o.customerName} (${o.governorate}), total ${egpEn(o.grandTotal)}`,
          link: `/orders/${o.id}`,
          data: { number: o.number, source: o.source },
          refType: 'ShippingOrder',
          refId: o.id,
          branchId: o.branchId,
        }));
      }
      case 'COD_OVERDUE': {
        const rows = await tx.$queryRaw<{ cid: string; name: string; n: bigint; amount: Prisma.Decimal; oldest: Date }[]>`
          SELECT c.id AS cid, c.name, COUNT(*)::bigint AS n, SUM(o."codDue") AS amount, MIN(o."deliveredAt") AS oldest
          FROM shipping_orders o JOIN shipping_companies c ON c.id = o."shippingCompanyId"
          WHERE o."collectionStatus" = 'PENDING_WITH_CARRIER' AND o."codDue" > 0
            AND o."deliveredAt" < now() - make_interval(days => ${cfg.days ?? 7}::int)
          GROUP BY c.id, c.name`;
        return rows.map((r) => ({
          key: r.cid,
          titleAr: `${r.name}: ${Number(r.n)} أوردر متسلم من أكتر من ${cfg.days} يوم وتحصيلهم ${egp(r.amount)} لسه ما اتسواش`,
          titleEn: `${r.name}: ${Number(r.n)} orders delivered over ${cfg.days} days ago, ${egpEn(r.amount)} COD not settled`,
          link: '/carriers',
          data: { orders: Number(r.n), amount: Number(r.amount).toFixed(2), oldest: r.oldest.toISOString() },
          refType: 'ShippingCompany',
          refId: r.cid,
        }));
      }
      case 'SHIFT_VARIANCE': {
        const rows = await tx.shift.findMany({
          where: { status: 'CLOSED', approvedAt: null, difference: { not: null } },
          select: { id: true, number: true, difference: true, branchId: true, device: { select: { name: true } } },
        });
        return rows
          .filter((s) => s.difference!.abs().greaterThan(cfg.threshold ?? 0))
          .map((s) => {
            const short = s.difference!.isNegative();
            const amount = s.difference!.abs();
            return {
              key: s.id,
              severity: short ? ('WARNING' as const) : ('INFO' as const),
              titleAr: `وردية ${s.number} (${s.device.name}) اتقفلت ${short ? 'بعجز' : 'بزيادة'} ${egp(amount)} — بانتظار الاعتماد`,
              titleEn: `Shift ${s.number} (${s.device.name}) closed ${short ? 'short' : 'over'} by ${egpEn(amount)} — awaiting approval`,
              link: '/shifts',
              data: { difference: s.difference!.toFixed(2) },
              refType: 'Shift',
              refId: s.id,
              branchId: s.branchId,
            };
          });
      }
      case 'SHIFT_OPEN_LONG': {
        const hours = cfg.hours ?? 14;
        const rows = await tx.shift.findMany({
          where: { status: 'OPEN', openedAt: { lt: new Date(Date.now() - hours * 3_600_000) } },
          select: { id: true, number: true, openedAt: true, branchId: true, device: { select: { name: true } } },
        });
        return rows.map((s) => {
          const h = Math.floor((Date.now() - s.openedAt.getTime()) / 3_600_000);
          return {
            key: s.id,
            titleAr: `وردية ${s.number} على ${s.device.name} مفتوحة من ${h} ساعة`,
            titleEn: `Shift ${s.number} on ${s.device.name} has been open for ${h} hours`,
            link: '/shifts',
            data: { openedAt: s.openedAt.toISOString() },
            refType: 'Shift',
            refId: s.id,
            branchId: s.branchId,
          };
        });
      }
      case 'EXPENSE_PENDING': {
        const rows = await tx.expense.findMany({
          where: { approval: 'PENDING', amount: { gte: cfg.minAmount ?? 0 } },
          select: { id: true, number: true, amount: true, branchId: true, description: true, category: { select: { nameAr: true, nameEn: true } } },
        });
        return rows.map((e) => ({
          key: e.id,
          titleAr: `مصروف ${e.number} بانتظار الاعتماد: ${e.category.nameAr} ${egp(e.amount)}`,
          titleEn: `Expense ${e.number} awaiting approval: ${e.category.nameEn ?? e.category.nameAr} ${egpEn(e.amount)}`,
          link: '/expenses',
          data: { amount: e.amount.toFixed(2), description: e.description },
          refType: 'Expense',
          refId: e.id,
          branchId: e.branchId,
        }));
      }
      case 'SUPPLIER_DUE': {
        const rows = await tx.$queryRaw<{ id: string; number: string; sname: string; bid: string; due: Date; balance: Prisma.Decimal; left: number }[]>`
          SELECT pi.id, pi.number, s.name AS sname, pi."branchId" AS bid, pi."dueDate" AS due,
            pi."receivedTotal" - pi."returnedTotal" - pi."paidTotal" AS balance,
            (pi."dueDate" - (now() AT TIME ZONE ${TZ})::date)::int AS left
          FROM purchase_invoices pi JOIN suppliers s ON s.id = pi."supplierId"
          WHERE pi.status IN ('PARTIALLY_RECEIVED', 'RECEIVED') AND pi."dueDate" IS NOT NULL
            AND pi."receivedTotal" - pi."returnedTotal" - pi."paidTotal" > 0
            AND pi."dueDate" <= (now() AT TIME ZONE ${TZ})::date + ${cfg.daysBefore ?? 3}::int`;
        return rows.map((r) => {
          const late = r.left < 0;
          const date = r.due.toISOString().slice(0, 10);
          return {
            key: r.id,
            severity: late ? ('CRITICAL' as const) : ('WARNING' as const),
            titleAr: late
              ? `فاتورة ${r.number} للمورد ${r.sname} متأخرة ${-r.left} يوم — المتبقي ${egp(r.balance)}`
              : `فاتورة ${r.number} للمورد ${r.sname} تستحق ${r.left === 0 ? 'اليوم' : `بعد ${r.left} يوم (${date})`} — المتبقي ${egp(r.balance)}`,
            titleEn: late
              ? `Invoice ${r.number} for ${r.sname} is ${-r.left} days overdue — ${egpEn(r.balance)} left`
              : `Invoice ${r.number} for ${r.sname} is due ${r.left === 0 ? 'today' : `in ${r.left} days (${date})`} — ${egpEn(r.balance)} left`,
            link: `/purchases/${r.id}`,
            data: { dueDate: date, balance: Number(r.balance).toFixed(2) },
            refType: 'PurchaseInvoice',
            refId: r.id,
            branchId: r.bid,
          };
        });
      }
      case 'PAYROLL_UNPAID': {
        const rows = await tx.$queryRaw<{ id: string; number: string; month: string; bid: string; n: bigint; amount: Prisma.Decimal }[]>`
          SELECT r.id, r.number, r.month, r."branchId" AS bid, COUNT(l.id)::bigint AS n, SUM(l."netPay") AS amount
          FROM payroll_runs r JOIN payroll_lines l ON l."runId" = r.id AND l."paidAt" IS NULL AND l."netPay" > 0
          WHERE r.status = 'APPROVED' GROUP BY r.id`;
        return rows.map((r) => ({
          key: r.id,
          titleAr: `مرتبات ${r.month}: ${Number(r.n)} موظف لسه ما قبضوش (${egp(r.amount)})`,
          titleEn: `Payroll ${r.month}: ${Number(r.n)} employees not paid yet (${egpEn(r.amount)})`,
          link: `/payroll/runs/${r.id}`,
          data: { employees: Number(r.n), amount: Number(r.amount).toFixed(2) },
          refType: 'PayrollRun',
          refId: r.id,
          branchId: r.bid,
        }));
      }
      case 'SYNC_FAILED': {
        const out: Alert[] = [];
        const dead = await tx.outboxEvent.count({ where: { destination: 'WEBSITE', status: 'DEAD' } });
        if (dead) {
          out.push({ key: 'dead', titleAr: `${dead} تحديث للموقع متوقف بعد محاولات متكررة — افتح شاشة المزامنة`, titleEn: `${dead} website updates stopped after repeated attempts — open the sync screen`, link: '/sync', data: { dead } });
        }
        const switches = await this.settings.get('sync.website', tx);
        const configured = (env().WEBSITE_ADAPTER === 'fake' && env().NODE_ENV !== 'production') || !!(env().WEBSITE_SUPABASE_URL && env().WEBSITE_SUPABASE_SERVICE_ROLE_KEY);
        const state = await tx.syncState.findUnique({ where: { destination: 'WEBSITE' } });
        const waiting = await tx.outboxEvent.count({ where: { destination: 'WEBSITE', status: { in: ['PENDING', 'FAILED', 'PROCESSING'] } } });
        const cutoff = Date.now() - (cfg.offlineMinutes ?? 30) * 60_000;
        const since = state?.lastSuccessAt?.getTime() ?? state?.lastAttemptAt?.getTime() ?? Date.now();
        if (switches.enabled && configured && state?.lastError && waiting > 0 && since < cutoff) {
          const minutes = Math.round((Date.now() - since) / 60_000);
          out.push({ key: 'offline', titleAr: `الموقع مش متصل من ${minutes} دقيقة و${waiting} تحديث مستني`, titleEn: `Website unreachable for ${minutes} minutes, ${waiting} updates waiting`, link: '/sync', data: { waiting, error: state.lastError } });
        }
        return out;
      }
      case 'SYNC_CONFLICT': {
        const orders = await tx.shippingOrder.findMany({ where: { status: 'CONFLICT' }, select: { id: true, number: true, externalOrderId: true, customerName: true, branchId: true } });
        const events = await tx.integrationEvent.findMany({ where: { source: 'WEBSITE', status: { in: ['CONFLICT', 'FAILED'] } }, select: { id: true, externalId: true, error: true } });
        return [
          ...orders.map((o) => ({
            key: o.id,
            titleAr: `أوردر الموقع ${o.externalOrderId ?? ''} (${o.number}) مالقاش رصيد — المحل باع القطع قبله`,
            titleEn: `Website order ${o.externalOrderId ?? ''} (${o.number}) found no stock — the shop sold it first`,
            link: '/sync',
            refType: 'ShippingOrder',
            refId: o.id,
            branchId: o.branchId,
          })),
          ...events.map((e) => ({
            key: e.id,
            titleAr: `أوردر الموقع ${e.externalId} ما اتسجلش: ${e.error ?? ''}`.slice(0, 300),
            titleEn: `Website order ${e.externalId} was not recorded: ${e.error ?? ''}`.slice(0, 300),
            link: '/sync',
            refType: 'IntegrationEvent',
            refId: e.id,
          })),
        ];
      }
      case 'BACKUP_FAILED': {
        const out: Alert[] = [];
        const policy = await this.settings.get('backup.policy', tx);
        const configured = !!env().BACKUP_ENCRYPTION_KEY;
        if (!configured) {
          // Development machines have no backup key; the shop's master host must.
          if (env().NODE_ENV === 'production') out.push({ key: 'not-configured', titleAr: 'النسخ الاحتياطي مش شغال: مفتاح التشفير مش متحدد على الجهاز الرئيسي', titleEn: 'Backups are not running: no encryption key on the master host', link: '/backups' });
          return out;
        }
        const regular = { kind: { in: ['AUTO', 'MANUAL'] } };
        const last = await tx.backupLog.findFirst({ where: regular, orderBy: { startedAt: 'desc' } });
        const lastOk = await tx.backupLog.findFirst({ where: { ...regular, status: { in: ['SUCCESS', 'VERIFIED'] } }, orderBy: { startedAt: 'desc' } });
        if (last?.status === 'FAILED') {
          out.push({ key: 'failed', titleAr: `آخر نسخة احتياطية فشلت: ${last.error ?? ''}`.slice(0, 300), titleEn: `The last backup failed: ${last.error ?? ''}`.slice(0, 300), link: '/backups', refType: 'BackupLog', refId: last.id });
        }
        const maxAge = (cfg.maxAgeHours ?? 3) * 3_600_000;
        const since = lastOk?.startedAt.getTime() ?? (await tx.backupLog.findFirst({ orderBy: { startedAt: 'asc' }, select: { startedAt: true } }))?.startedAt.getTime() ?? null;
        if (policy.enabled && since !== null && Date.now() - since > maxAge) {
          const hours = Math.floor((Date.now() - since) / 3_600_000);
          out.push({ key: 'stale', titleAr: lastOk ? `مفيش نسخة احتياطية ناجحة من ${hours} ساعة` : 'مفيش ولا نسخة احتياطية ناجحة لحد دلوقتي', titleEn: lastOk ? `No successful backup for ${hours} hours` : 'No successful backup yet', link: '/backups' });
        }
        const copies = ((lastOk?.copies ?? []) as { target: string; ok: boolean; error?: string }[]).filter((c) => !c.ok);
        if (copies.length) {
          const where = copies.map((c) => (c.target === 'CLOUD' ? 'السحابة' : 'الجهاز التاني')).join(' و');
          out.push({ key: 'copy', titleAr: `آخر نسخة ما اتنسختش على ${where}: ${copies[0].error ?? ''}`.slice(0, 300), titleEn: `The last backup was not copied to ${copies.map((c) => (c.target === 'CLOUD' ? 'the cloud' : 'the second device')).join(' and ')}`, link: '/backups', refType: 'BackupLog', refId: lastOk!.id });
        }
        const lastVerify = await tx.backupLog.findFirst({ where: { verifiedAt: { not: null }, prunedAt: null }, orderBy: { verifiedAt: 'desc' } });
        const vr = lastVerify?.verifyResult as { ok?: boolean; error?: string; mismatches?: string[] } | null;
        if (lastVerify && vr && vr.ok === false) {
          out.push({ key: 'verify', titleAr: `اختبار استعادة النسخة ${lastVerify.name} فشل: ${vr.error ?? vr.mismatches?.[0] ?? ''}`.slice(0, 300), titleEn: `Restore test of ${lastVerify.name} failed`, link: '/backups', refType: 'BackupLog', refId: lastVerify.id });
        }
        return out;
      }
      default:
        return [];
    }
  }

  // ───────────────────────── inbox ─────────────────────────

  async list(user: AuthUser, query: unknown) {
    const f = parse(listSchema, query);
    const where: Prisma.NotificationRecipientWhereInput = {
      userId: user.id,
      ...(f.status === 'unread' ? { readAt: null, notification: { resolvedAt: null } } : {}),
      ...(f.status === 'open' ? { notification: { resolvedAt: null } } : {}),
    };
    if (f.type || f.before) {
      where.notification = {
        ...(where.notification as object),
        ...(f.type ? { type: f.type } : {}),
        ...(f.before ? { lastOccurredAt: { lt: f.before } } : {}),
      };
    }
    const rows = await this.prisma.notificationRecipient.findMany({
      where,
      include: { notification: true },
      orderBy: [{ notification: { lastOccurredAt: 'desc' } }],
      take: f.limit,
    });
    return {
      items: rows.map((r) => ({
        id: r.notification.id,
        type: r.notification.type,
        severity: r.notification.severity,
        titleAr: r.notification.titleAr,
        titleEn: r.notification.titleEn,
        link: ((r.notification.body as { link?: string } | null)?.link ?? null) as string | null,
        occurrences: r.notification.occurrences,
        createdAt: r.notification.createdAt,
        lastOccurredAt: r.notification.lastOccurredAt,
        resolvedAt: r.notification.resolvedAt,
        readAt: r.readAt,
      })),
      unread: await this.unreadCount(user.id),
    };
  }

  unreadCount(userId: string) {
    return this.prisma.notificationRecipient.count({ where: { userId, readAt: null, notification: { resolvedAt: null } } });
  }

  async markRead(user: AuthUser, id: string) {
    const r = await this.prisma.notificationRecipient.updateMany({ where: { userId: user.id, notificationId: parse(uuid, id), readAt: null }, data: { readAt: new Date() } });
    return { ok: true, updated: r.count, unread: await this.unreadCount(user.id) };
  }

  async markAllRead(user: AuthUser) {
    const r = await this.prisma.notificationRecipient.updateMany({ where: { userId: user.id, readAt: null }, data: { readAt: new Date() } });
    return { ok: true, updated: r.count, unread: 0 };
  }
}

/** Runs the scanner in the background (not under tests, where scans are triggered explicitly). */
@Injectable()
export class NotificationScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer: NodeJS.Timeout | null = null;
  private readonly log = new Logger('NotificationScheduler');
  constructor(private readonly notifications: NotificationsService) {}

  onApplicationBootstrap() {
    if (env().NODE_ENV === 'test' || env().DISABLE_JOBS) return;
    const run = () =>
      maintenance.active ? undefined : this.notifications.scan().catch((e: Error) => this.log.error(`scan failed: ${e.message}`));
    setTimeout(run, 15_000).unref();
    this.timer = setInterval(run, 2 * 60_000);
    this.timer.unref();
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }
}

@Controller()
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get('notifications')
  list(@CurrentUser() user: AuthUser, @Query() q: unknown) {
    return this.notifications.list(user, q);
  }

  @Get('notifications/unread-count')
  async unread(@CurrentUser() user: AuthUser) {
    return { unread: await this.notifications.unreadCount(user.id) };
  }

  @Post('notifications/read-all')
  @HttpCode(200)
  readAll(@CurrentUser() user: AuthUser) {
    return this.notifications.markAllRead(user);
  }

  @Post('notifications/:id/read')
  @HttpCode(200)
  read(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.notifications.markRead(user, id);
  }

  @Post('notifications/scan')
  @HttpCode(200)
  @RequirePermission('settings.manage')
  scan() {
    return this.notifications.scan();
  }

  @Get('notification-rules')
  @RequirePermission('settings.manage')
  async rules() {
    const rules = await this.notifications.rules();
    return NOTIFICATION_TYPES.map((d, n) => ({

      kind: d.kind,
      severity: d.severity,
      ar: d.ar,
      en: d.en,
      descAr: d.descAr,
      descEn: d.descEn,
      permissions: d.permissions,
      defaultRoles: d.defaultRoles,
      configLabels: d.configLabels ?? {},
      ...rules[n]!,
    }));
  }

  @Put('notification-rules/:type')
  @RequirePermission('settings.manage')
  setRule(@Param('type') type: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.notifications.setRule(type, body, req);
  }
}
