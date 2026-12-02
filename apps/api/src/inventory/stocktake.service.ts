import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { AuditContext, AuditService } from '../audit/audit.service';
import { assertBranchAccess } from '../auth/auth.guard';
import { AuthUser } from '../auth/auth.types';
import { branchDocument } from '../common/sequences';
import { conflict, notFound } from '../common/validation';
import { ACCOUNTS, postJournal } from '../finance/ledger';
import { PrismaService } from '../prisma/prisma.service';
import { applyMovement, defaultLocation, type MovementResult } from './inventory.engine';

const D = (v: string | number | Prisma.Decimal) => new Prisma.Decimal(v.toString());

export const createStocktakeSchema = z
  .object({
    locationId: z.string().uuid().optional(),
    scope: z.enum(['FULL', 'PARTIAL', 'CATEGORY', 'BRAND']),
    categoryIds: z.array(z.string().uuid()).default([]),
    brandIds: z.array(z.string().uuid()).default([]),
    notes: z.string().trim().max(500).optional(),
  })
  .refine((v) => v.scope !== 'CATEGORY' || v.categoryIds.length > 0, { message: 'اختر نوعًا واحدًا على الأقل', path: ['categoryIds'] })
  .refine((v) => v.scope !== 'BRAND' || v.brandIds.length > 0, { message: 'اختر براندًا واحدًا على الأقل', path: ['brandIds'] });

export const countSchema = z
  .object({
    barcode: z.string().trim().min(1).max(64).optional(),
    variantId: z.string().uuid().optional(),
    /** ADD = scanned one more (default 1); SET = typed the full counted quantity. */
    mode: z.enum(['ADD', 'SET']).default('ADD'),
    quantity: z.number().int().min(0).max(1_000_000).default(1),
    note: z.string().trim().max(200).optional(),
  })
  .refine((v) => v.barcode || v.variantId, { message: 'امسح الباركود أو اختر الصنف' });

export const approveSchema = z.object({
  /** For full counts: items nobody counted are treated as 0 on hand (otherwise they are left unchanged). */
  uncountedAsZero: z.boolean().default(false),
  reason: z.string().trim().max(300).optional(),
});

/**
 * Stocktaking (R14). Variance is measured against the system quantity at the moment each item is counted,
 * so sales that happen during a long count do not create false differences.
 */
@Injectable()
export class StocktakeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async create(user: AuthUser, ctx: AuditContext, input: z.infer<typeof createStocktakeSchema>) {
    return this.prisma.$transaction(async (tx) => {
      const location = input.locationId
        ? await tx.storageLocation.findUnique({ where: { id: input.locationId }, include: { branch: true } })
        : await defaultLocation(tx);
      if (!location) throw notFound('المخزن');
      assertBranchAccess(user, location.branchId);
      const open = await tx.stocktake.findFirst({ where: { locationId: location.id, status: { in: ['OPEN', 'COUNTING', 'REVIEW'] } } });
      if (open) throw conflict('STOCKTAKE_OPEN', `يوجد جرد مفتوح بالفعل (${open.number}) لهذا المخزن`);

      const number = (await branchDocument(tx, 'STK', location.branch.code)).formatted;
      const st = await tx.stocktake.create({
        data: {
          number,
          branchId: location.branchId,
          locationId: location.id,
          scope: input.scope,
          scopeFilter: { categoryIds: input.categoryIds, brandIds: input.brandIds },
          status: 'COUNTING',
          notes: input.notes ?? null,
          createdById: user.id,
        },
      });
      // Scoped counts pre-list the expected items (with the system quantity at this moment); partial counts start empty.
      if (input.scope !== 'PARTIAL') {
        const where: Prisma.ProductVariantWhereInput = {
          status: { not: 'ARCHIVED' },
          product: {
            status: { not: 'ARCHIVED' },
            ...(input.scope === 'CATEGORY' ? { OR: [{ categoryId: { in: input.categoryIds } }, { subcategoryId: { in: input.categoryIds } }] } : {}),
            ...(input.scope === 'BRAND' ? { brandId: { in: input.brandIds } } : {}),
          },
        };
        const variants = await tx.productVariant.findMany({
          where,
          select: { id: true, avgCost: true, balances: { where: { locationId: location.id }, select: { onHand: true } } },
        });
        await tx.stocktakeLine.createMany({
          data: variants.map((v) => ({ stocktakeId: st.id, variantId: v.id, systemQty: v.balances[0]?.onHand ?? 0, unitCost: v.avgCost })),
        });
      }
      await this.audit.record(tx, { ...ctx, branchId: location.branchId }, { action: 'stocktake.create', entityType: 'Stocktake', entityId: st.id, after: input });
      return st;
    });
  }

  list() {
    return this.prisma.stocktake.findMany({ orderBy: { createdAt: 'desc' }, take: 100, include: { _count: { select: { lines: true } } } });
  }

  async get(id: string) {
    const st = await this.prisma.stocktake.findUnique({ where: { id } });
    if (!st) throw notFound('الجرد');
    const lines = await this.prisma.stocktakeLine.findMany({
      where: { stocktakeId: id },
      include: {
        variant: {
          select: {
            id: true,
            nameAr: true,
            seq: true,
            product: { select: { id: true, code: true, nameAr: true, brand: { select: { nameAr: true } } } },
            barcodes: { where: { kind: 'INTERNAL' }, select: { value: true } },
          },
        },
      },
      orderBy: [{ countedAt: { sort: 'desc', nulls: 'last' } }],
    });
    const counted = lines.filter((l) => l.countedQty !== null);
    const variance = counted.reduce(
      (a, l) => {
        const diff = l.countedQty! - l.systemQty;
        const value = D(l.unitCost).times(diff);
        if (diff > 0) {
          a.surplusQty += diff;
          a.surplusValue = a.surplusValue.plus(value);
        } else if (diff < 0) {
          a.shortageQty += -diff;
          a.shortageValue = a.shortageValue.plus(value.abs());
        }
        return a;
      },
      { surplusQty: 0, shortageQty: 0, surplusValue: D(0), shortageValue: D(0) },
    );
    return {
      ...st,
      lines: lines.map((l) => ({ ...l, difference: l.countedQty === null ? null : l.countedQty - l.systemQty })),
      stats: {
        lines: lines.length,
        counted: counted.length,
        surplusQty: variance.surplusQty,
        shortageQty: variance.shortageQty,
        surplusValue: variance.surplusValue.toFixed(2),
        shortageValue: variance.shortageValue.toFixed(2),
      },
    };
  }

  /** One scan = +1 (mode ADD); typing a number sets the count (mode SET). */
  async count(user: AuthUser, id: string, input: z.infer<typeof countSchema>) {
    return this.prisma.$transaction(async (tx) => {
      const st = await tx.stocktake.findUnique({ where: { id } });
      if (!st) throw notFound('الجرد');
      if (st.status !== 'COUNTING') throw conflict('STOCKTAKE_CLOSED', 'الجرد ليس في مرحلة العد');
      let variantId = input.variantId;
      if (input.barcode) {
        const bc = await tx.productBarcode.findUnique({ where: { value: input.barcode } });
        if (!bc) throw notFound(`الباركود ${input.barcode}`);
        variantId = bc.variantId;
      }
      const variant = await tx.productVariant.findUnique({
        where: { id: variantId! },
        include: { product: { select: { code: true, nameAr: true } }, balances: { where: { locationId: st.locationId } } },
      });
      if (!variant) throw notFound('الصنف');
      // System quantity is re-read at count time (see class comment).
      const systemQty = variant.balances[0]?.onHand ?? 0;
      const existing = await tx.stocktakeLine.findUnique({ where: { stocktakeId_variantId: { stocktakeId: id, variantId: variant.id } } });
      const countedQty = input.mode === 'SET' ? input.quantity : (existing?.countedQty ?? 0) + input.quantity;
      const line = await tx.stocktakeLine.upsert({
        where: { stocktakeId_variantId: { stocktakeId: id, variantId: variant.id } },
        create: { stocktakeId: id, variantId: variant.id, systemQty, countedQty, unitCost: variant.avgCost, countedById: user.id, countedAt: new Date(), note: input.note },
        update: { systemQty, countedQty, unitCost: variant.avgCost, countedById: user.id, countedAt: new Date(), note: input.note ?? undefined },
      });
      return {
        lineId: line.id,
        variantId: variant.id,
        productCode: variant.product.code,
        name: variant.nameAr ? `${variant.product.nameAr} — ${variant.nameAr}` : variant.product.nameAr,
        systemQty,
        countedQty,
        difference: countedQty - systemQty,
      };
    });
  }

  async submit(user: AuthUser, ctx: AuditContext, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const st = await tx.stocktake.findUnique({ where: { id } });
      if (!st) throw notFound('الجرد');
      if (st.status !== 'COUNTING') throw conflict('STOCKTAKE_CLOSED', 'الجرد ليس في مرحلة العد');
      const counted = await tx.stocktakeLine.count({ where: { stocktakeId: id, countedQty: { not: null } } });
      if (counted === 0) throw conflict('NOTHING_COUNTED', 'لم يتم عد أي صنف');
      await tx.stocktake.update({ where: { id }, data: { status: 'REVIEW' } });
      await this.audit.record(tx, ctx, { action: 'stocktake.submit', entityType: 'Stocktake', entityId: id });
      return { ok: true };
    });
  }

  async reopen(ctx: AuditContext, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const st = await tx.stocktake.findUnique({ where: { id } });
      if (!st || st.status !== 'REVIEW') throw conflict('STOCKTAKE_STATE', 'لا يمكن إعادة فتح هذا الجرد');
      await tx.stocktake.update({ where: { id }, data: { status: 'COUNTING' } });
      await this.audit.record(tx, ctx, { action: 'stocktake.reopen', entityType: 'Stocktake', entityId: id });
      return { ok: true };
    });
  }

  async cancel(ctx: AuditContext, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const st = await tx.stocktake.findUnique({ where: { id } });
      if (!st || !['OPEN', 'COUNTING', 'REVIEW'].includes(st.status)) throw conflict('STOCKTAKE_STATE', 'لا يمكن إلغاء هذا الجرد');
      await tx.stocktake.update({ where: { id }, data: { status: 'CANCELLED' } });
      await this.audit.record(tx, ctx, { action: 'stocktake.cancel', entityType: 'Stocktake', entityId: id });
      return { ok: true };
    });
  }

  /** Posts the differences as STOCKTAKE movements + journal (gains vs. losses). Requires stocktake.approve. */
  async approve(user: AuthUser, ctx: AuditContext, id: string, input: z.infer<typeof approveSchema>) {
    return this.prisma.$transaction(
      async (tx) => {
        // Serializes concurrent approvals of the same count.
        const locked = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM stocktakes WHERE id = ${id}::uuid FOR UPDATE`;
        if (!locked[0]) throw notFound('الجرد');
        if (locked[0].status !== 'REVIEW') throw conflict('STOCKTAKE_STATE', 'يجب إرسال الجرد للمراجعة قبل الاعتماد');
        const st = await tx.stocktake.findUniqueOrThrow({ where: { id } });
        const lines = await tx.stocktakeLine.findMany({ where: { stocktakeId: id } });

        const gains: MovementResult[] = [];
        const losses: MovementResult[] = [];
        for (const l of lines) {
          let delta: number;
          if (l.countedQty === null) {
            if (!input.uncountedAsZero || st.scope === 'PARTIAL') continue;
            const bal = await tx.inventoryBalance.findUnique({ where: { variantId_locationId: { variantId: l.variantId, locationId: st.locationId } } });
            delta = -(bal?.onHand ?? 0);
            await tx.stocktakeLine.update({ where: { id: l.id }, data: { countedQty: 0, systemQty: bal?.onHand ?? 0, note: 'لم يُعد — اعتُبر صفرًا' } });
          } else {
            delta = l.countedQty - l.systemQty;
          }
          if (delta === 0) continue;
          const r = await applyMovement(tx, {
            variantId: l.variantId,
            locationId: st.locationId,
            type: 'STOCKTAKE',
            quantity: delta,
            unitCost: l.unitCost,
            includeExpired: true,
            // Surplus on an expiry-tracked item goes to a dedicated stocktake batch (expiry to be reviewed).
            batch: delta > 0 ? { batchNumber: `STK-${st.number}`, expiryDate: null } : undefined,
            refType: 'STOCKTAKE',
            refId: st.id,
            refLineId: l.id,
            reason: `جرد ${st.number}`,
            userId: user.id,
          });
          (delta > 0 ? gains : losses).push(r);
        }
        const gain = gains.reduce((a, r) => a.plus(r.totalCost), D(0));
        const loss = losses.reduce((a, r) => a.plus(r.totalCost), D(0));
        await postJournal(tx, {
          branchId: st.branchId,
          refType: 'STOCKTAKE',
          refId: st.id,
          memo: `فروق الجرد ${st.number}`,
          createdById: user.id,
          lines: [
            { account: ACCOUNTS.INVENTORY, debit: gain },
            { account: ACCOUNTS.STOCK_GAINS, credit: gain },
            { account: ACCOUNTS.INVENTORY_LOSSES, debit: loss },
            { account: ACCOUNTS.INVENTORY, credit: loss },
          ],
        });
        await tx.stocktake.update({ where: { id }, data: { status: 'APPROVED', approvedById: user.id, approvedAt: new Date() } });
        await this.audit.record(tx, { ...ctx, branchId: st.branchId }, {
          action: 'stocktake.approve',
          entityType: 'Stocktake',
          entityId: id,
          after: { gain: gain.toFixed(2), loss: loss.toFixed(2), adjustedLines: gains.length + losses.length },
          reason: input.reason ?? null,
        });
        return { gain: gain.toFixed(2), loss: loss.toFixed(2), adjustedLines: gains.length + losses.length };
      },
      { timeout: 120_000 },
    );
  }
}
