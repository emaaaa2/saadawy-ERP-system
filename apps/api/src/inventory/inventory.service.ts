import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { AuditContext, AuditService } from '../audit/audit.service';
import { assertBranchAccess } from '../auth/auth.guard';
import { AuthUser } from '../auth/auth.types';
import { adjustmentSchema } from '../catalog/catalog.schemas';
import { AppError } from '../common/errors';
import { randomUUID } from 'node:crypto';
import { branchDocument } from '../common/sequences';
import { conflict, notFound } from '../common/validation';
import { ACCOUNTS, postJournal } from '../finance/ledger';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { applyMovement, defaultLocation, locationOfCondition, type MovementResult } from './inventory.engine';

const D = (v: string | number | Prisma.Decimal) => new Prisma.Decimal(v.toString());

@Injectable()
export class InventoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
  ) {}

  locations(user: AuthUser) {
    return this.prisma.storageLocation.findMany({
      where: { status: 'ACTIVE', ...(user.isSuperAdmin ? {} : { branchId: { in: user.branches.map((b) => b.id) } }) },
      orderBy: [{ isDefault: 'desc' }, { code: 'asc' }],
      include: { branch: { select: { id: true, code: true, nameAr: true } } },
    });
  }

  /**
   * Damage / loss / expiry write-off / manual +/- adjustment (R13). Always a documented movement with a reason,
   * plus the matching journal entry — balances are never edited directly.
   */
  async adjust(user: AuthUser, ctx: AuditContext, input: z.infer<typeof adjustmentSchema>) {
    return this.prisma.$transaction(
      async (tx) => {
        const location = input.locationId
          ? await tx.storageLocation.findUnique({ where: { id: input.locationId }, include: { branch: true } })
          : await defaultLocation(tx);
        if (!location) throw notFound('المخزن');
        if (location.condition !== 'SELLABLE') throw conflict('INVALID_LOCATION', 'التسويات تتم على مخزن البيع');
        assertBranchAccess(user, location.branchId);

        const number = (await branchDocument(tx, 'ADJ', location.branch.code)).formatted;
        const adjustmentId = randomUUID();
        const holding = input.type === 'DAMAGE' ? await locationOfCondition(tx, location.branchId, 'DAMAGED') : input.type === 'EXPIRED' ? await locationOfCondition(tx, location.branchId, 'EXPIRED') : null;

        const ins: MovementResult[] = [];
        const outs: MovementResult[] = [];
        for (const line of input.lines) {
          const qty = input.type === 'ADJUSTMENT' ? line.quantity : -line.quantity;
          const r = await applyMovement(tx, {
            variantId: line.variantId,
            locationId: location.id,
            type: input.type,
            quantity: qty,
            unitCost: line.unitCost,
            batchId: line.batchId,
            batch: line.batch ? { batchNumber: line.batch.batchNumber, expiryDate: line.batch.expiryDate ?? null } : undefined,
            includeExpired: input.type !== 'ADJUSTMENT',
            refType: 'ADJUSTMENT',
            refId: adjustmentId,
            reason: input.reason,
            userId: user.id,
          });
          (qty > 0 ? ins : outs).push(r);
          // Written-off goods are kept (at zero value) in the damaged / expired store for follow-up and disposal.
          if (holding && qty < 0) {
            const tracked = (await tx.productVariant.findUniqueOrThrow({ where: { id: line.variantId }, include: { product: { select: { tracksExpiry: true } } } }))
              .product.tracksExpiry;
            await applyMovement(tx, {
              variantId: line.variantId,
              locationId: holding.id,
              type: input.type,
              quantity: -qty,
              unitCost: '0',
              // Tracked products need a batch in the holding store too; written-off goods share one batch.
              batch: tracked ? { batchNumber: 'WRITE-OFF' } : undefined,
              refType: 'ADJUSTMENT',
              refId: adjustmentId,
              reason: input.reason,
              userId: user.id,
            });
          }
        }
        const gain = ins.reduce((a, r) => a.plus(r.totalCost), D(0));
        const loss = outs.reduce((a, r) => a.plus(r.totalCost), D(0));
        const journalEntryId = await postJournal(tx, {
          branchId: location.branchId,
          refType: 'ADJUSTMENT',
          refId: adjustmentId,
          memo: `${number} — ${input.reason}`,
          createdById: user.id,
          lines: [
            { account: ACCOUNTS.INVENTORY, debit: gain },
            { account: ACCOUNTS.STOCK_GAINS, credit: gain },
            { account: ACCOUNTS.INVENTORY_LOSSES, debit: loss },
            { account: ACCOUNTS.INVENTORY, credit: loss },
          ],
        });
        const doc = await tx.inventoryAdjustment.create({
          data: {
            id: adjustmentId,
            number,
            branchId: location.branchId,
            locationId: location.id,
            type: input.type,
            reason: input.reason,
            totalCost: gain.minus(loss),
            journalEntryId,
            createdById: user.id,
          },
        });
        await this.audit.record(tx, { ...ctx, branchId: location.branchId }, {
          action: 'inventory.adjust',
          entityType: 'InventoryAdjustment',
          entityId: doc.id,
          after: { number, type: input.type, lines: input.lines, value: gain.minus(loss).toFixed(2) },
          reason: input.reason,
        });
        return { id: doc.id, number, totalCost: doc.totalCost.toFixed(2) };
      },
      { timeout: 30_000 },
    );
  }

  async adjustments(page: number, pageSize: number) {
    const [total, rows] = await Promise.all([
      this.prisma.inventoryAdjustment.count(),
      this.prisma.inventoryAdjustment.findMany({ orderBy: { createdAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize }),
    ]);
    const users = new Map(
      (await this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.createdById))] } }, select: { id: true, displayName: true } })).map(
        (u) => [u.id, u.displayName],
      ),
    );
    return { total, page, pageSize, items: rows.map((r) => ({ ...r, userName: users.get(r.createdById) ?? null })) };
  }

  async adjustmentDetail(id: string) {
    const doc = await this.prisma.inventoryAdjustment.findUnique({ where: { id } });
    if (!doc) throw notFound('التسوية');
    const lines = await this.prisma.inventoryMovement.findMany({
      where: { refType: 'ADJUSTMENT', refId: id, locationId: doc.locationId },
      include: { variant: { include: { product: { select: { code: true, nameAr: true } } } }, batch: true },
      orderBy: { createdAt: 'asc' },
    });
    return { ...doc, lines };
  }

  /** Stock valuation and alert counts for the inventory dashboard (R13, R05). */
  async summary() {
    const warnDays = await this.settings.get('product.expiryWarningDays');
    const [val] = await this.prisma.$queryRaw<
      { cost_value: Prisma.Decimal | null; retail_value: Prisma.Decimal | null; units: bigint | null; reserved: bigint | null }[]
    >`
      SELECT SUM(b."onHand" * v."avgCost") AS cost_value,
             SUM(b."onHand" * COALESCE(v."salePrice", p."salePrice")) AS retail_value,
             SUM(b."onHand")::bigint AS units, SUM(b."reserved")::bigint AS reserved
      FROM inventory_balances b
      JOIN storage_locations l ON l.id = b."locationId" AND l.condition = 'SELLABLE'
      JOIN product_variants v ON v.id = b."variantId"
      JOIN products p ON p.id = v."productId"`;
    const [counts] = await this.prisma.$queryRaw<{ products: bigint; out_of_stock: bigint; low_stock: bigint }[]>`
      SELECT COUNT(*)::bigint AS products,
             COUNT(*) FILTER (WHERE s.avail <= 0)::bigint AS out_of_stock,
             COUNT(*) FILTER (WHERE s.avail > 0 AND s.avail <= p."minStock")::bigint AS low_stock
      FROM products p
      LEFT JOIN LATERAL (
        SELECT COALESCE(SUM(b."onHand" - b."reserved"), 0) AS avail
        FROM product_variants v JOIN inventory_balances b ON b."variantId" = v.id
        JOIN storage_locations l ON l.id = b."locationId" AND l.condition = 'SELLABLE'
        WHERE v."productId" = p.id
      ) s ON true
      WHERE p.status = 'ACTIVE'`;
    const [expiry] = await this.prisma.$queryRaw<{ expired: bigint; soon: bigint }[]>`
      SELECT COUNT(DISTINCT b.id) FILTER (WHERE b."expiryDate" < CURRENT_DATE)::bigint AS expired,
             COUNT(DISTINCT b.id) FILTER (WHERE b."expiryDate" >= CURRENT_DATE AND b."expiryDate" <= CURRENT_DATE + ${warnDays}::int)::bigint AS soon
      FROM batches b JOIN batch_balances bb ON bb."batchId" = b.id AND bb."onHand" > 0
      JOIN storage_locations l ON l.id = bb."locationId" AND l.condition = 'SELLABLE'`;
    return {
      costValue: (val?.cost_value ?? D(0)).toFixed(2),
      retailValue: (val?.retail_value ?? D(0)).toFixed(2),
      units: Number(val?.units ?? 0),
      reserved: Number(val?.reserved ?? 0),
      activeProducts: Number(counts?.products ?? 0),
      outOfStock: Number(counts?.out_of_stock ?? 0),
      lowStock: Number(counts?.low_stock ?? 0),
      expiredBatches: Number(expiry?.expired ?? 0),
      expiringBatches: Number(expiry?.soon ?? 0),
      expiryWarningDays: warnDays,
    };
  }

  /** Batches with stock, nearest expiry first (R13 expiry follow-up). */
  async expiry(withinDays: number | undefined, includeExpired: boolean) {
    const days = withinDays ?? (await this.settings.get('product.expiryWarningDays'));
    return this.prisma.$queryRaw<
      {
        batchId: string;
        batchNumber: string;
        expiryDate: Date;
        onHand: number;
        variantId: string;
        variantName: string | null;
        productId: string;
        code: number;
        nameAr: string;
        costValue: Prisma.Decimal;
      }[]
    >`
      SELECT b.id AS "batchId", b."batchNumber", b."expiryDate", SUM(bb."onHand")::int AS "onHand",
             v.id AS "variantId", v."nameAr" AS "variantName", p.id AS "productId", p.code, p."nameAr",
             SUM(bb."onHand" * v."avgCost") AS "costValue"
      FROM batches b
      JOIN batch_balances bb ON bb."batchId" = b.id AND bb."onHand" > 0
      JOIN storage_locations l ON l.id = bb."locationId" AND l.condition = 'SELLABLE'
      JOIN product_variants v ON v.id = b."variantId"
      JOIN products p ON p.id = v."productId"
      WHERE b."expiryDate" IS NOT NULL
        AND b."expiryDate" <= CURRENT_DATE + ${days}::int
        ${includeExpired ? Prisma.empty : Prisma.sql`AND b."expiryDate" >= CURRENT_DATE`}
      GROUP BY b.id, v.id, p.id
      ORDER BY b."expiryDate" ASC`;
  }
}

/** Thrown when a requested stock change would break a rule the user should see in plain language. */
export const stockRule = (message: string) => new AppError('STOCK_RULE', message, HttpStatus.CONFLICT);
