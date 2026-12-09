import { HttpStatus } from '@nestjs/common';
import { MovementType, Prisma } from '@prisma/client';
import { cost as toCost, dec, movingAverageCost, sum } from '@saadawy/shared';
import { AppError } from '../common/errors';

type Tx = Prisma.TransactionClient;

/** Movement types that bring stock in at a new purchase price and therefore update the moving average (D11). */
// A customer return re-enters at the cost it left with, so the ledger and the stock valuation stay equal.
const COST_SETTING_TYPES = new Set<MovementType>(['OPENING', 'PURCHASE_RECEIPT', 'SALE_RETURN', 'SHIPMENT_RETURN']);

export interface BatchInput {
  batchNumber: string;
  expiryDate?: Date | null;
  productionDate?: Date | null;
}

export interface MovementInput {
  variantId: string;
  locationId: string;
  type: MovementType;
  /** Signed: positive = stock in, negative = stock out. Never zero. */
  quantity: number;
  /** Stock in only. Defaults to the variant's current average cost. */
  unitCost?: Prisma.Decimal | string;
  /** Stock in for expiry-tracked products: which batch receives the goods. */
  batch?: BatchInput;
  /** Stock out: take from this batch only (otherwise FEFO). */
  batchId?: string;
  /** Stock out: allow taking expired batches (write-offs). Sales never do. */
  includeExpired?: boolean;
  refType: string;
  refId: string;
  refLineId?: string;
  reason?: string;
  userId: string;
}

export interface MovementResult {
  quantity: number;
  /** Σ |qty| × unit cost, always positive. */
  totalCost: Prisma.Decimal;
  unitCost: Prisma.Decimal;
  balanceAfter: number;
  movementIds: string[];
}

export const insufficientStock = (variantId: string, available: number, requested: number) =>
  new AppError('INSUFFICIENT_STOCK', `الكمية المتاحة ${available} فقط`, HttpStatus.CONFLICT, { variantId, available, requested });

async function resolveBatch(tx: Tx, variantId: string, b: BatchInput) {
  const batchNumber = b.batchNumber.trim();
  const existing = await tx.batch.findFirst({
    where: { variantId, batchNumber, expiryDate: b.expiryDate ?? null },
  });
  if (existing) return existing;
  return tx.batch.create({
    data: { variantId, batchNumber, expiryDate: b.expiryDate ?? null, productionDate: b.productionDate ?? null },
  });
}

/**
 * The ONLY code path that changes stock (R13: no direct balance edits).
 * Writes the ledger row(s) and the balance in the caller's transaction; the database CHECK constraints are the
 * final guard against negative stock even if two cashiers sell the last unit at the same instant.
 */
export async function applyMovement(tx: Tx, m: MovementInput): Promise<MovementResult> {
  if (!Number.isInteger(m.quantity) || m.quantity === 0) throw new Error('Movement quantity must be a non-zero integer');
  const variant = await tx.productVariant.findUniqueOrThrow({
    where: { id: m.variantId },
    include: { product: { select: { tracksExpiry: true } } },
  });
  const tracked = variant.product.tracksExpiry;

  if (m.quantity > 0) {
    const qty = m.quantity;
    const unitCost = toCost(m.unitCost ?? variant.avgCost);
    if (unitCost.isNegative()) throw new Error('Unit cost cannot be negative');
    // Validate everything before the first write.
    if (tracked && !m.batch && !m.batchId) {
      throw new AppError('BATCH_REQUIRED', 'هذا الصنف يتطلب رقم تشغيلة وتاريخ صلاحية', HttpStatus.UNPROCESSABLE_ENTITY, { variantId: m.variantId });
    }

    if (COST_SETTING_TYPES.has(m.type)) {
      // Row-lock the variant first: two receipts of the same item serialise here, so neither average is lost.
      const locked = await tx.$queryRaw<{ avgCost: Prisma.Decimal }[]>`
        SELECT "avgCost" FROM product_variants WHERE id = ${m.variantId}::uuid FOR UPDATE`;
      variant.avgCost = locked[0]!.avgCost;
      // Locks the variant's balances so concurrent receipts compute the average from consistent quantities.
      const totals = await tx.$queryRaw<{ qty: bigint | null }[]>`
        SELECT COALESCE(SUM(x."onHand"), 0)::bigint AS qty FROM (
          SELECT b."onHand" FROM inventory_balances b
          JOIN storage_locations l ON l.id = b."locationId"
          WHERE b."variantId" = ${m.variantId}::uuid AND l.condition = 'SELLABLE'
          FOR UPDATE OF b
        ) x`;
      const onHandBefore = Number(totals[0]?.qty ?? 0);
      const newAvg = movingAverageCost(onHandBefore, variant.avgCost.toString(), qty, unitCost);
      await tx.productVariant.update({ where: { id: variant.id }, data: { avgCost: new Prisma.Decimal(newAvg.toFixed(4)) } });
    }

    const rows = await tx.$queryRaw<{ onHand: number }[]>`
      INSERT INTO inventory_balances ("variantId", "locationId", "onHand", "reserved", "updatedAt")
      VALUES (${m.variantId}::uuid, ${m.locationId}::uuid, ${qty}, 0, now())
      ON CONFLICT ("variantId", "locationId")
      DO UPDATE SET "onHand" = inventory_balances."onHand" + ${qty}, "updatedAt" = now()
      RETURNING "onHand"`;
    const balanceAfter = rows[0]!.onHand;

    let batchId: string | null = null;
    if (tracked) {
      batchId = m.batchId ?? (await resolveBatch(tx, m.variantId, m.batch!)).id;
      await tx.$executeRaw`
        INSERT INTO batch_balances ("batchId", "locationId", "onHand") VALUES (${batchId}::uuid, ${m.locationId}::uuid, ${qty})
        ON CONFLICT ("batchId", "locationId") DO UPDATE SET "onHand" = batch_balances."onHand" + ${qty}`;
    }

    const mv = await tx.inventoryMovement.create({
      data: {
        variantId: m.variantId,
        locationId: m.locationId,
        batchId,
        type: m.type,
        quantity: qty,
        unitCost: new Prisma.Decimal(unitCost.toFixed(4)),
        balanceAfter,
        refType: m.refType,
        refId: m.refId,
        refLineId: m.refLineId ?? null,
        reason: m.reason ?? null,
        userId: m.userId,
      },
    });
    return {
      quantity: qty,
      unitCost: new Prisma.Decimal(unitCost.toFixed(4)),
      totalCost: new Prisma.Decimal(unitCost.times(qty).toFixed(2)),
      balanceAfter,
      movementIds: [mv.id],
    };
  }

  // ── Stock out ──
  const need = -m.quantity;
  const updated = await tx.$queryRaw<{ onHand: number }[]>`
    UPDATE inventory_balances SET "onHand" = "onHand" - ${need}, "updatedAt" = now()
    WHERE "variantId" = ${m.variantId}::uuid AND "locationId" = ${m.locationId}::uuid
      AND "onHand" - "reserved" >= ${need}
    RETURNING "onHand"`;
  if (updated.length === 0) {
    const bal = await tx.inventoryBalance.findUnique({
      where: { variantId_locationId: { variantId: m.variantId, locationId: m.locationId } },
    });
    throw insufficientStock(m.variantId, bal ? bal.onHand - bal.reserved : 0, need);
  }
  const finalOnHand = updated[0]!.onHand;
  const unitCost = toCost(variant.avgCost);

  // Slices: one per batch for tracked products (FEFO), a single slice otherwise.
  const slices: { batchId: string | null; qty: number }[] = [];
  if (tracked) {
    const candidates = await tx.$queryRaw<{ batchId: string; onHand: number; expiryDate: Date | null }[]>`
      SELECT bb."batchId", bb."onHand", b."expiryDate"
      FROM batch_balances bb JOIN batches b ON b.id = bb."batchId"
      WHERE b."variantId" = ${m.variantId}::uuid AND bb."locationId" = ${m.locationId}::uuid AND bb."onHand" > 0
        ${m.batchId ? Prisma.sql`AND bb."batchId" = ${m.batchId}::uuid` : Prisma.empty}
        ${m.includeExpired || m.batchId ? Prisma.empty : Prisma.sql`AND (b."expiryDate" IS NULL OR b."expiryDate" >= CURRENT_DATE)`}
      ORDER BY b."expiryDate" ASC NULLS LAST, b."createdAt" ASC
      FOR UPDATE OF bb`;
    let remaining = need;
    for (const c of candidates) {
      if (remaining === 0) break;
      const take = Math.min(remaining, c.onHand);
      slices.push({ batchId: c.batchId, qty: take });
      remaining -= take;
    }
    if (remaining > 0) {
      // Batches cannot cover it (e.g. the rest is expired): the whole movement is rejected and rolled back.
      throw new AppError('INSUFFICIENT_BATCH_STOCK', 'لا توجد تشغيلات صالحة كافية لهذه الكمية', HttpStatus.CONFLICT, {
        variantId: m.variantId,
        available: need - remaining,
        requested: need,
      });
    }
    for (const s of slices) {
      await tx.$executeRaw`
        UPDATE batch_balances SET "onHand" = "onHand" - ${s.qty}
        WHERE "batchId" = ${s.batchId}::uuid AND "locationId" = ${m.locationId}::uuid`;
    }
  } else {
    slices.push({ batchId: null, qty: need });
  }

  const ids: string[] = [];
  let running = finalOnHand + need;
  for (const s of slices) {
    running -= s.qty;
    const mv = await tx.inventoryMovement.create({
      data: {
        variantId: m.variantId,
        locationId: m.locationId,
        batchId: s.batchId,
        type: m.type,
        quantity: -s.qty,
        unitCost: new Prisma.Decimal(unitCost.toFixed(4)),
        balanceAfter: running,
        refType: m.refType,
        refId: m.refId,
        refLineId: m.refLineId ?? null,
        reason: m.reason ?? null,
        userId: m.userId,
      },
    });
    ids.push(mv.id);
  }
  return {
    quantity: -need,
    unitCost: new Prisma.Decimal(unitCost.toFixed(4)),
    totalCost: new Prisma.Decimal(unitCost.times(need).toFixed(2)),
    balanceAfter: finalOnHand,
    movementIds: ids,
  };
}

/** Sum of movement costs, for journal entries. */
export function totalCostOf(results: MovementResult[]): Prisma.Decimal {
  return new Prisma.Decimal(sum(results.map((r) => dec(r.totalCost.toString()))).toFixed(2));
}

/** Default sellable location of a branch (the first branch's main store in this phase). */
export async function defaultLocation(tx: Tx, branchId?: string) {
  const loc = await tx.storageLocation.findFirst({
    where: { condition: 'SELLABLE', isDefault: true, status: 'ACTIVE', ...(branchId ? { branchId } : {}) },
    include: { branch: true },
    orderBy: { createdAt: 'asc' },
  });
  if (!loc) throw new AppError('NO_LOCATION', 'لا يوجد مخزن افتراضي، أكمل إعداد النظام أولًا', HttpStatus.CONFLICT);
  return loc;
}

export async function locationOfCondition(tx: Tx, branchId: string, condition: 'DAMAGED' | 'EXPIRED') {
  return tx.storageLocation.findFirst({ where: { branchId, condition, status: 'ACTIVE' }, orderBy: { createdAt: 'asc' } });
}
