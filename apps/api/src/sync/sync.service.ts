import { Controller, Get, HttpCode, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown, Param, Post, Query, Req } from '@nestjs/common';
import { OutboxEvent, Prisma } from '@prisma/client';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import type { AppRequest } from '../auth/auth.types';
import { auditCtx, RequirePermission } from '../auth/decorators';
import { AppError } from '../common/errors';
import { conflict, notFound, parse, uuid } from '../common/validation';
import { env } from '../config/env';
import { VouchersService } from '../pos/vouchers.service';
import { maintenance, SYSTEM_ACTOR } from '../common/system';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService, type SettingValue } from '../settings/settings.service';
import { OrdersService } from '../shipping/orders.service';
import { FakeWebsite, OfflineError, type WebsiteAdapter, type WebsiteOrder } from './website.adapter';
import { WebsiteLink } from './website.link';

export const DEST = 'WEBSITE';
export { SYSTEM_ACTOR };
export const MAX_ATTEMPTS = 8;
const BATCH = 200;
/** 10 s, 20 s, 40 s … capped at 15 minutes. */
export const backoffMs = (attempts: number) => Math.min(15 * 60_000, 10_000 * 2 ** Math.max(0, attempts - 1));

type Switches = SettingValue<'sync.website'>;

/** ERP order status → what the website shows. null = nothing to tell the website yet. */
export function websiteStatus(status: string): 'confirmed' | 'delivered' | 'cancelled' | null {
  if (['PREPARING', 'READY_TO_SHIP', 'SHIPPED', 'OUT_FOR_DELIVERY'].includes(status)) return 'confirmed';
  if (status === 'DELIVERED' || status === 'RETURNED_PARTIAL') return 'delivered';
  if (['CANCELLED', 'REJECTED', 'RETURNED_FULL'].includes(status)) return 'cancelled';
  return null;
}

@Injectable()
export class SyncService {
  private readonly log = new Logger('Sync');
  private running: Promise<unknown> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly orders: OrdersService,
    private readonly audit: AuditService,
    private readonly link: WebsiteLink,
    private readonly vouchers: VouchersService,
  ) {}

  private get adapter() {
    return this.link.adapter;
  }

  /** Tests and demos plug in a fake website. */
  setAdapter(adapter: WebsiteAdapter | null) {
    this.link.set(adapter);
  }

  get configured() {
    return this.adapter !== null;
  }

  // ───────────────────────── status screen ─────────────────────────

  async status() {
    const switches = await this.settings.get('sync.website');
    const state = await this.prisma.syncState.findUnique({ where: { destination: DEST } });
    const counts = await this.prisma.outboxEvent.groupBy({ by: ['status'], where: { destination: DEST }, _count: { _all: true } });
    const n = (s: string) => counts.find((c) => c.status === s)?._count._all ?? 0;
    const oldest = await this.prisma.outboxEvent.findFirst({ where: { destination: DEST, status: { in: ['PENDING', 'FAILED', 'PROCESSING'] } }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } });
    const conflicts = await this.conflictCount();
    const online = state?.lastAttemptAt ? !state.lastError && !!state.lastSuccessAt && state.lastSuccessAt >= state.lastAttemptAt : null;
    return {
      configured: this.configured,
      adapter: this.adapter?.name ?? null,
      switches,
      active: this.configured && switches.enabled,
      online,
      lastSuccessAt: state?.lastSuccessAt ?? null,
      lastAttemptAt: state?.lastAttemptAt ?? null,
      lastError: state?.lastError ?? null,
      ordersSince: state?.inboundCursor ?? null,
      queue: { pending: n('PENDING') + n('FAILED') + n('PROCESSING'), retrying: n('FAILED'), dead: n('DEAD'), sent: n('SENT'), oldestPendingAt: oldest?.createdAt ?? null },
      conflicts,
    };
  }

  private async conflictCount() {
    const [orders, events] = await Promise.all([
      this.prisma.shippingOrder.count({ where: { status: 'CONFLICT' } }),
      this.prisma.integrationEvent.count({ where: { source: DEST, status: { in: ['CONFLICT', 'FAILED'] } } }),
    ]);
    return orders + events;
  }

  // ───────────────────────── one sync cycle ─────────────────────────

  /** One cycle: check the connection, pull new website orders, push queued changes. Never runs twice at once. */
  runOnce() {
    if (this.running) return this.running as ReturnType<SyncService['cycle']>;
    const p = this.cycle().finally(() => {
      this.running = null;
    });
    this.running = p;
    return p;
  }

  private async cycle() {
    if (!this.adapter) return { skipped: 'NOT_CONFIGURED' as const };
    const switches = await this.settings.get('sync.website');
    if (!switches.enabled) return { skipped: 'DISABLED' as const };
    const adapter = this.adapter;
    const now = new Date();
    // Events a crashed cycle left half-way go back in line (as FAILED: a newer PENDING may already exist).
    await this.prisma.outboxEvent.updateMany({ where: { destination: DEST, status: 'PROCESSING', nextAttemptAt: { lt: new Date(Date.now() - 5 * 60_000) } }, data: { status: 'FAILED', nextAttemptAt: now } });
    await this.prisma.syncState.upsert({ where: { destination: DEST }, create: { destination: DEST, lastAttemptAt: now }, update: { lastAttemptAt: now } });
    try {
      await adapter.ping();
      const pulled = switches.pullOrders ? await this.pullOrders(adapter) : { received: 0, imported: 0, conflicts: 0 };
      const pushed = await this.pushPending(adapter, switches);
      if (pushed.offline) throw new OfflineError(pushed.offline);
      // After the orders (a voucher used there is known by now) and their statuses (a cancelled order freed its voucher).
      if (switches.vouchers) await this.vouchers.syncWebsite(adapter);
      await this.prisma.syncState.update({ where: { destination: DEST }, data: { lastSuccessAt: new Date(), lastError: null } });
      return { skipped: null, online: true, pulled, pushed };
    } catch (e) {
      const message = (e as Error).message.slice(0, 500);
      await this.prisma.syncState.update({ where: { destination: DEST }, data: { lastError: message } });
      if (e instanceof OfflineError) return { skipped: null, online: false, error: message };
      this.log.error(`sync cycle failed: ${message}`);
      return { skipped: null, online: true, error: message };
    }
  }

  // ───────────────────────── inbound: website orders ─────────────────────────

  private async pullOrders(adapter: WebsiteAdapter) {
    let state = await this.prisma.syncState.findUniqueOrThrow({ where: { destination: DEST } });
    if (!state.inboundCursor) {
      // First run: only orders placed from now on. Older ones were handled on the website before the link.
      state = await this.prisma.syncState.update({ where: { destination: DEST }, data: { inboundCursor: new Date().toISOString() } });
    }
    const start = new Date(state.inboundCursor!);
    const since = new Date(Math.max(start.getTime(), Date.now() - 30 * 86_400_000));
    const orders = await adapter.fetchOrders(since);
    const fresh = orders.filter((o) => new Date(o.created_at) >= start && o.order_number);
    if (fresh.length) {
      await this.prisma.integrationEvent.createMany({
        data: fresh.map((o) => ({ direction: 'INBOUND' as const, source: DEST, externalId: o.order_number, eventType: 'order.created', payload: o as unknown as Prisma.InputJsonValue })),
        skipDuplicates: true,
      });
    }
    const todo = await this.prisma.integrationEvent.findMany({ where: { source: DEST, eventType: 'order.created', status: 'RECEIVED' }, orderBy: { receivedAt: 'asc' }, take: 500 });
    let imported = 0;
    let conflicts = 0;
    for (const ev of todo) {
      const r = await this.importOne(ev.id);
      if (r === 'PROCESSED') imported++;
      else if (r === 'CONFLICT') conflicts++;
    }
    return { received: fresh.length, imported, conflicts };
  }

  /** Website order → ERP order (or a conflict a person must look at). Safe to call again. */
  async importOne(eventId: string): Promise<'PROCESSED' | 'CONFLICT' | 'FAILED'> {
    const ev = await this.prisma.integrationEvent.findUniqueOrThrow({ where: { id: eventId } });
    const o = ev.payload as unknown as WebsiteOrder;
    const lines: { variantId: string; quantity: number; unitPrice: string; name: string }[] = [];
    const unknown: string[] = [];
    for (const item of o.items ?? []) {
      const code = Number(item.sku);
      const variant = item.variant_id
        ? await this.prisma.productVariant.findUnique({ where: { websiteVariantId: item.variant_id }, include: { product: true } })
        : Number.isInteger(code)
          ? await this.prisma.productVariant.findFirst({ where: { product: { code }, seq: 0 }, include: { product: true } })
          : null;
      if (!variant || (Number.isInteger(code) && variant.product.code !== code)) {
        unknown.push(`${item.sku ?? '?'} ${item.name}`);
        continue;
      }
      lines.push({ variantId: variant.id, quantity: item.quantity, unitPrice: String(item.sale_price ?? item.price), name: item.name });
    }
    const finish = (status: 'PROCESSED' | 'CONFLICT' | 'FAILED', error: string | null) =>
      this.prisma.integrationEvent.update({ where: { id: ev.id }, data: { status, error, processedAt: new Date() } }).then(() => status);
    if (unknown.length || !lines.length) return finish('CONFLICT', `أصناف غير معروفة في ERP: ${unknown.join('، ') || 'لا توجد أصناف'}`);
    try {
      const r = await this.orders.importExternal(
        { id: SYSTEM_ACTOR, ctx: { userId: null } },
        {
          externalOrderId: o.order_number,
          customerName: o.customer_name,
          phone: o.phone,
          governorate: o.governorate || 'غير محدد',
          address: o.address,
          paidOnline: o.payment_method === 'card',
          lines,
          discount: String(o.discount ?? 0),
          shippingFee: String(o.shipping_fee ?? 0),
          websiteTotal: String(o.total ?? 0),
          notes: o.coupon_code ? `كوبون ${o.coupon_code}` : null,
          voucher: o.voucher_code && Number(o.voucher_amount) > 0 ? { code: o.voucher_code, amount: String(o.voucher_amount) } : null,
        },
      );
      return finish('PROCESSED', r.conflict);
    } catch (e) {
      return finish('FAILED', (e as Error).message.slice(0, 500));
    }
  }

  // ───────────────────────── outbound: queued changes ─────────────────────────

  private async pushPending(adapter: WebsiteAdapter, switches: Switches) {
    const claimed = await this.prisma.$queryRaw<OutboxEvent[]>`
      UPDATE outbox_events SET status = 'PROCESSING', "nextAttemptAt" = now()
      WHERE id IN (
        SELECT id FROM outbox_events
        WHERE destination = ${DEST} AND status IN ('PENDING', 'FAILED') AND "nextAttemptAt" <= now()
        ORDER BY "createdAt" LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
      RETURNING *`;
    let sent = 0;
    let failed = 0;
    let offline: string | null = null;
    for (const ev of claimed) {
      if (offline) {
        // Connection dropped mid-batch: the rest waits, attempts untouched.
        await this.release(ev.id, null);
        continue;
      }
      try {
        await this.send(adapter, ev, switches);
        await this.prisma.outboxEvent.update({ where: { id: ev.id }, data: { status: 'SENT', sentAt: new Date(), lastError: null } });
        sent++;
      } catch (e) {
        const message = (e as Error).message.slice(0, 500);
        if (e instanceof OfflineError) {
          offline = message;
          await this.release(ev.id, message);
          continue;
        }
        failed++;
        const attempts = ev.attempts + 1;
        const dead = attempts >= MAX_ATTEMPTS;
        await this.prisma.outboxEvent.update({
          where: { id: ev.id },
          data: { status: dead ? 'DEAD' : 'FAILED', attempts, lastError: message, nextAttemptAt: new Date(Date.now() + backoffMs(attempts)) },
        });
      }
    }
    return { claimed: claimed.length, sent, failed, offline };
  }

  /** Back in line untouched (no attempt counted); PENDING again unless a newer PENDING already covers the same subject. */
  private async release(id: string, error: string | null) {
    await this.prisma.$executeRaw`
      UPDATE outbox_events e SET "nextAttemptAt" = now(), "lastError" = COALESCE(${error}, e."lastError"),
        status = CASE WHEN e."coalesceKey" IS NOT NULL AND EXISTS (
          SELECT 1 FROM outbox_events o WHERE o."coalesceKey" = e."coalesceKey" AND o.status = 'PENDING' AND o.id <> e.id) THEN 'FAILED'::"OutboxStatus" ELSE 'PENDING'::"OutboxStatus" END
      WHERE e.id = ${id}::uuid`;
  }

  /** What the website may sell: sellable − reserved − safety stock (D10); 0 when the product is not published. */
  async publishQty(variantId: string) {
    const [row] = await this.prisma.$queryRaw<{ avail: bigint; published: boolean; active: boolean; reserve: number | null }[]>`
      SELECT COALESCE((SELECT SUM(b."onHand" - b.reserved) FROM inventory_balances b JOIN storage_locations l ON l.id = b."locationId" AND l.condition = 'SELLABLE'
               WHERE b."variantId" = v.id), 0)::bigint AS avail,
             p."publishOnWebsite" AS published, (p.status = 'ACTIVE' AND v.status = 'ACTIVE') AS active, p."websiteReserveQty" AS reserve
      FROM product_variants v JOIN products p ON p.id = v."productId" WHERE v.id = ${variantId}::uuid`;
    if (!row || !row.published || !row.active) return 0;
    const reserve = row.reserve ?? (await this.settings.get('product.websiteReserveQty'));
    return Math.max(0, Number(row.avail) - reserve);
  }

  private async pushVariantStock(adapter: WebsiteAdapter, variantId: string) {
    const v = await this.prisma.productVariant.findUniqueOrThrow({ where: { id: variantId }, include: { product: { select: { code: true } } } });
    if (v.seq > 0 && !v.websiteVariantId) throw new Error(`اللون "${v.nameAr ?? v.seq}" من الصنف ${v.product.code} غير مربوط بلون على الموقع`);
    await adapter.pushStock({ sku: String(v.product.code), websiteVariantId: v.seq > 0 ? v.websiteVariantId : null, stock: await this.publishQty(v.id) });
  }

  private async send(adapter: WebsiteAdapter, ev: OutboxEvent, s: Switches) {
    if (ev.topic === 'stock.changed') {
      if (s.pushStock) await this.pushVariantStock(adapter, ev.aggregateId);
      return;
    }
    if (ev.topic === 'product.changed') {
      const p = await this.prisma.product.findUniqueOrThrow({ where: { id: ev.aggregateId }, include: { variants: { select: { id: true } } } });
      if (s.pushPrices && p.publishOnWebsite && p.status === 'ACTIVE') await adapter.pushPrice(String(p.code), Number(p.salePrice));
      if (s.pushStock) for (const v of p.variants) await this.pushVariantStock(adapter, v.id);
      return;
    }
    if (ev.topic === 'order.status_changed') {
      if (!s.pushOrderStatus) return;
      const o = await this.prisma.shippingOrder.findUniqueOrThrow({ where: { id: ev.aggregateId }, select: { status: true, externalOrderId: true } });
      const target = websiteStatus(o.status);
      if (target && o.externalOrderId) await adapter.setOrderStatus(o.externalOrderId, target);
      return;
    }
    throw new Error(`نوع حدث غير معروف: ${ev.topic}`);
  }

  // ───────────────────────── manual actions ─────────────────────────

  async events(query: unknown) {
    const f = parse(z.object({ status: z.enum(['PENDING', 'FAILED', 'DEAD', 'SENT', 'PROCESSING']).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }), query);
    const rows = await this.prisma.outboxEvent.findMany({
      where: { destination: DEST, ...(f.status ? { status: f.status } : { status: { not: 'SENT' } }) },
      orderBy: { createdAt: 'desc' },
      take: f.limit,
    });
    return rows.map((r) => ({ id: r.id, topic: r.topic, aggregateType: r.aggregateType, aggregateId: r.aggregateId, status: r.status, attempts: r.attempts, lastError: r.lastError, nextAttemptAt: r.nextAttemptAt, createdAt: r.createdAt, sentAt: r.sentAt }));
  }

  async retry(id: string, req: AppRequest) {
    const ev = await this.prisma.outboxEvent.findUnique({ where: { id: parse(uuid, id) } });
    if (!ev) throw notFound('الحدث');
    if (!['FAILED', 'DEAD'].includes(ev.status)) throw conflict('EVENT_STATE', 'الحدث ليس متوقفًا');
    await this.prisma.$transaction(async (tx) => {
      await tx.outboxEvent.update({ where: { id: ev.id }, data: { status: 'FAILED', attempts: 0, nextAttemptAt: new Date() } });
      await this.audit.record(tx, auditCtx(req), { action: 'sync.retry', entityType: 'OutboxEvent', entityId: ev.id, before: { status: ev.status, attempts: ev.attempts } });
    });
    return { ok: true };
  }

  async retryAllDead(req: AppRequest) {
    return this.prisma.$transaction(async (tx) => {
      const r = await tx.outboxEvent.updateMany({ where: { destination: DEST, status: 'DEAD' }, data: { status: 'FAILED', attempts: 0, nextAttemptAt: new Date() } });
      await this.audit.record(tx, auditCtx(req), { action: 'sync.retry_all', entityType: 'OutboxEvent', after: { count: r.count } });
      return { ok: true, count: r.count };
    });
  }

  /** Queues every published variant and product (first link, or after fixing a mapping). Coalesces with what is queued. */
  async fullSync(req: AppRequest) {
    return this.prisma.$transaction(async (tx) => {
      const stock = await tx.$executeRaw`
        INSERT INTO outbox_events (id, topic, "aggregateType", "aggregateId", payload, "coalesceKey", destination, status, attempts, "nextAttemptAt", "createdAt")
        SELECT gen_random_uuid(), 'product.changed', 'Product', p.id, '{}'::jsonb, 'product:' || p.id, ${DEST}, 'PENDING', 0, now(), now()
        FROM products p WHERE p."publishOnWebsite"
        ON CONFLICT ("coalesceKey") WHERE status = 'PENDING' AND "coalesceKey" IS NOT NULL DO NOTHING`;
      await this.audit.record(tx, auditCtx(req), { action: 'sync.full', entityType: 'OutboxEvent', after: { queued: stock } });
      return { ok: true, queued: stock };
    });
  }

  async conflicts() {
    const [orders, events] = await Promise.all([
      this.prisma.shippingOrder.findMany({
        where: { status: 'CONFLICT' },
        orderBy: { createdAt: 'asc' },
        select: { id: true, number: true, externalOrderId: true, customerName: true, grandTotal: true, prepaidAmount: true, createdAt: true, statusHistory: { where: { toStatus: 'CONFLICT' }, orderBy: { createdAt: 'desc' }, take: 1, select: { note: true } } },
      }),
      this.prisma.integrationEvent.findMany({ where: { source: DEST, status: { in: ['CONFLICT', 'FAILED'] } }, orderBy: { receivedAt: 'asc' } }),
    ]);
    return {
      orders: orders.map((o) => ({ id: o.id, number: o.number, externalOrderId: o.externalOrderId, customerName: o.customerName, grandTotal: o.grandTotal.toFixed(2), prepaid: o.prepaidAmount.toFixed(2), createdAt: o.createdAt, reason: o.statusHistory[0]?.note ?? null })),
      events: events.map((e) => {
        const p = e.payload as unknown as WebsiteOrder;
        return { id: e.id, externalId: e.externalId, status: e.status, error: e.error, receivedAt: e.receivedAt, customerName: p.customer_name, total: p.total, items: (p.items ?? []).map((i) => `${i.quantity} × ${i.name} (${i.sku ?? '?'})`) };
      }),
    };
  }

  async reprocess(id: string, req: AppRequest) {
    const ev = await this.prisma.integrationEvent.findUnique({ where: { id: parse(uuid, id) } });
    if (!ev || ev.source !== DEST) throw notFound('الحدث');
    if (!['CONFLICT', 'FAILED'].includes(ev.status)) throw conflict('EVENT_STATE', 'تم التعامل مع هذا الأوردر بالفعل');
    await this.prisma.integrationEvent.update({ where: { id: ev.id }, data: { status: 'RECEIVED', error: null } });
    const status = await this.importOne(ev.id);
    await this.audit.recordStandalone(auditCtx(req), { action: 'sync.reprocess', entityType: 'IntegrationEvent', entityId: ev.id, after: { externalId: ev.externalId, status } });
    const after = await this.prisma.integrationEvent.findUniqueOrThrow({ where: { id: ev.id } });
    return { status, error: after.error };
  }

  async ignore(id: string, req: AppRequest) {
    const ev = await this.prisma.integrationEvent.findUnique({ where: { id: parse(uuid, id) } });
    if (!ev || ev.source !== DEST) throw notFound('الحدث');
    if (!['CONFLICT', 'FAILED'].includes(ev.status)) throw conflict('EVENT_STATE', 'تم التعامل مع هذا الأوردر بالفعل');
    await this.prisma.$transaction(async (tx) => {
      await tx.integrationEvent.update({ where: { id: ev.id }, data: { status: 'IGNORED', processedAt: new Date() } });
      await this.audit.record(tx, auditCtx(req), { action: 'sync.ignore', entityType: 'IntegrationEvent', entityId: ev.id, after: { externalId: ev.externalId, error: ev.error } });
    });
    return { ok: true };
  }
}

/** Runs a cycle every 20 seconds (not under tests, where cycles are triggered explicitly). */
@Injectable()
export class SyncScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer: NodeJS.Timeout | null = null;
  constructor(private readonly sync: SyncService) {}
  onApplicationBootstrap() {
    if (env().NODE_ENV === 'test' || env().DISABLE_JOBS) return;
    this.timer = setInterval(() => void (maintenance.active ? undefined : this.sync.runOnce().catch(() => undefined)), 20_000);
    this.timer.unref();
  }
  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }
}

@Controller('sync')
@RequirePermission('sync.manage')
export class SyncController {
  constructor(private readonly sync: SyncService) {}

  @Get('status')
  status() {
    return this.sync.status();
  }

  @Post('run')
  @HttpCode(200)
  async run() {
    if (!this.sync.configured) throw new AppError('SYNC_NOT_CONFIGURED', 'الربط بالموقع غير مُعد على الخادم (بيانات Supabase في ملف .env)', 409);
    return this.sync.runOnce();
  }

  @Post('full')
  @HttpCode(200)
  full(@Req() req: AppRequest) {
    return this.sync.fullSync(req);
  }

  @Get('events')
  events(@Query() q: unknown) {
    return this.sync.events(q);
  }

  @Post('events/retry-dead')
  @HttpCode(200)
  retryDead(@Req() req: AppRequest) {
    return this.sync.retryAllDead(req);
  }

  @Post('events/:id/retry')
  @HttpCode(200)
  retry(@Param('id') id: string, @Req() req: AppRequest) {
    return this.sync.retry(id, req);
  }

  @Get('conflicts')
  conflicts() {
    return this.sync.conflicts();
  }

  @Post('inbound/:id/reprocess')
  @HttpCode(200)
  reprocess(@Param('id') id: string, @Req() req: AppRequest) {
    return this.sync.reprocess(id, req);
  }

  @Post('inbound/:id/ignore')
  @HttpCode(200)
  ignore(@Param('id') id: string, @Req() req: AppRequest) {
    return this.sync.ignore(id, req);
  }
}

export { FakeWebsite };
