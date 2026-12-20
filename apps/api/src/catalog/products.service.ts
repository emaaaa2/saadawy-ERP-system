import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { dec, money as toMoney, priceFromProfit, profitFromPrice } from '@saadawy/shared';
import { z } from 'zod';
import { AuditContext, AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { AppError } from '../common/errors';
import { nextSequence } from '../common/sequences';
import { conflict, forbidden, notFound } from '../common/validation';
import { ACCOUNTS, postJournal } from '../finance/ledger';
import { applyMovement, defaultLocation, totalCostOf, type MovementResult } from '../inventory/inventory.engine';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import {
  addBarcodeSchema,
  bulkUpdateSchema,
  createProductSchema,
  listProductsSchema,
  updateProductSchema,
  updateVariantSchema,
  variantSchema,
} from './catalog.schemas';

type Tx = Prisma.TransactionClient;
const D = (v: string | number | Prisma.Decimal) => new Prisma.Decimal(v.toString());

/** Internal barcode (D08): product code for a product without variants, code + 2-digit variant number otherwise. */
export function internalBarcode(code: number, seq: number) {
  return seq === 0 ? String(code) : `${code}${String(seq).padStart(2, '0')}`;
}

const productInclude = {
  category: { select: { id: true, nameAr: true, nameEn: true } },
  subcategory: { select: { id: true, nameAr: true, nameEn: true } },
  brand: { select: { id: true, nameAr: true, nameEn: true } },
  images: { orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }] },
  variants: {
    orderBy: { seq: 'asc' },
    include: { attributes: true, barcodes: { orderBy: { createdAt: 'asc' } } },
  },
} satisfies Prisma.ProductInclude;

type ProductRow = Prisma.ProductGetPayload<{ include: typeof productInclude }>;

@Injectable()
export class ProductsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
  ) {}

  // ───────────────────────── helpers ─────────────────────────

  /** Rejects duplicates inside the request and against every barcode already stored (R07). */
  private async assertBarcodesFree(tx: Tx, values: string[]) {
    const seen = new Set<string>();
    const dupInRequest = values.filter((v) => (seen.has(v) ? true : (seen.add(v), false)));
    if (dupInRequest.length) {
      throw conflict('BARCODE_DUPLICATE', `الباركود مكرر: ${dupInRequest[0]}`, { barcodes: dupInRequest });
    }
    if (!values.length) return;
    const taken = await tx.productBarcode.findMany({
      where: { value: { in: values } },
      include: { variant: { include: { product: { select: { code: true, nameAr: true } } } } },
    });
    if (taken.length) {
      const t = taken[0]!;
      throw conflict('BARCODE_TAKEN', `الباركود ${t.value} مسجل للصنف ${t.variant.product.code} - ${t.variant.product.nameAr}`, {
        barcodes: taken.map((b) => ({ value: b.value, productCode: b.variant.product.code })),
      });
    }
  }

  private async assertTaxonomy(tx: Tx, input: { categoryId?: string | null; subcategoryId?: string | null; brandId?: string | null }) {
    if (input.categoryId && !(await tx.category.findFirst({ where: { id: input.categoryId, parentId: null } }))) {
      throw new AppError('VALIDATION_FAILED', 'النوع غير موجود', HttpStatus.UNPROCESSABLE_ENTITY, { fields: { categoryId: 'النوع غير موجود' } });
    }
    if (input.subcategoryId) {
      const sub = await tx.category.findUnique({ where: { id: input.subcategoryId } });
      if (!sub || !sub.parentId || (input.categoryId && sub.parentId !== input.categoryId)) {
        throw new AppError('VALIDATION_FAILED', 'النوع الفرعي لا يتبع النوع المختار', HttpStatus.UNPROCESSABLE_ENTITY, {
          fields: { subcategoryId: 'النوع الفرعي لا يتبع النوع المختار' },
        });
      }
    }
    if (input.brandId && !(await tx.brand.findUnique({ where: { id: input.brandId } }))) {
      throw new AppError('VALIDATION_FAILED', 'البراند غير موجود', HttpStatus.UNPROCESSABLE_ENTITY, { fields: { brandId: 'البراند غير موجود' } });
    }
  }

  /** Hides purchase cost and profit from users without products.view_cost (R22) — enforced in the API response. */
  present(p: ProductRow, user: AuthUser, stock?: Map<string, { onHand: number; reserved: number }>) {
    const showCost = user.permissions.has('products.view_cost');
    const variants = p.variants.map((v) => {
      const price = v.salePrice ?? p.salePrice;
      const s = stock?.get(v.id) ?? { onHand: 0, reserved: 0 };
      return {
        id: v.id,
        seq: v.seq,
        isDefault: v.isDefault,
        nameAr: v.nameAr,
        nameEn: v.nameEn,
        colorHex: v.colorHex,
        imagePath: v.imagePath,
        status: v.status,
        salePrice: price.toFixed(2),
        priceOverride: v.salePrice !== null,
        attributes: v.attributes.map((a) => ({ type: a.type, valueAr: a.valueAr, valueEn: a.valueEn })),
        barcodes: v.barcodes.map((b) => ({ id: b.id, value: b.value, kind: b.kind })),
        onHand: s.onHand,
        reserved: s.reserved,
        available: s.onHand - s.reserved,
        ...(showCost
          ? {
              avgCost: v.avgCost.toFixed(4),
              profitPercent: profitFromPrice(v.avgCost.toString(), price.toString())?.toFixed(2) ?? null,
            }
          : {}),
      };
    });
    return {
      id: p.id,
      code: p.code,
      nameAr: p.nameAr,
      nameEn: p.nameEn,
      category: p.category,
      subcategory: p.subcategory,
      brand: p.brand,
      hasVariants: p.hasVariants,
      salePrice: p.salePrice.toFixed(2),
      minStock: p.minStock,
      maxDiscountPercent: p.maxDiscountPercent.toFixed(2),
      tracksExpiry: p.tracksExpiry,
      warrantyMonths: p.warrantyMonths,
      descriptionAr: p.descriptionAr,
      descriptionEn: p.descriptionEn,
      ingredientsAr: p.ingredientsAr,
      ingredientsEn: p.ingredientsEn,
      usageAr: p.usageAr,
      usageEn: p.usageEn,
      specsAr: p.specsAr,
      specsEn: p.specsEn,
      internalNotes: p.internalNotes,
      status: p.status,
      publishOnWebsite: p.publishOnWebsite,
      version: p.version,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      images: p.images.map((i) => ({ id: i.id, path: i.path, isPrimary: i.isPrimary })),
      variants,
      onHand: variants.reduce((a, v) => a + v.onHand, 0),
      reserved: variants.reduce((a, v) => a + v.reserved, 0),
      available: variants.reduce((a, v) => a + v.available, 0),
    };
  }

  async stockByVariant(tx: Tx | PrismaService, variantIds: string[]) {
    if (!variantIds.length) return new Map<string, { onHand: number; reserved: number }>();
    const rows = await tx.$queryRaw<{ variantId: string; onHand: number; reserved: number }[]>`
      SELECT b."variantId", SUM(b."onHand")::int AS "onHand", SUM(b."reserved")::int AS "reserved"
      FROM inventory_balances b JOIN storage_locations l ON l.id = b."locationId"
      WHERE l.condition = 'SELLABLE' AND b."variantId" IN (${Prisma.join(variantIds.map((id) => Prisma.sql`${id}::uuid`))})
      GROUP BY b."variantId"`;
    return new Map(rows.map((r) => [r.variantId, { onHand: r.onHand, reserved: r.reserved }]));
  }

  // ───────────────────────── create ─────────────────────────

  async create(user: AuthUser, ctx: AuditContext, input: z.infer<typeof createProductSchema>) {
    const productId = await this.prisma.$transaction((tx) => this.createInTx(tx, user, ctx, input), { timeout: 30_000 });
    return this.get(user, productId);
  }

  /** Creates one product inside an existing transaction (used by the form and by all-or-nothing Excel import). */
  async createInTx(tx: Tx, user: AuthUser, ctx: AuditContext, input: z.infer<typeof createProductSchema>): Promise<string> {
    const cost = toMoney(input.purchaseCost);
    const salePrice = input.salePrice !== undefined ? toMoney(input.salePrice) : priceFromProfit(cost, input.profitPercent!);
    const hasVariants = input.variants.length > 1 || input.variants.some((v) => v.attributes.length > 0);
    const wantsOpening = input.variants.some((v) => v.openingStock.length > 0);
    if (input.tracksExpiry) {
      for (const v of input.variants) {
        for (const o of v.openingStock) {
          if (!o.batchNumber || !o.expiryDate) {
            throw new AppError('VALIDATION_FAILED', 'الصنف يتطلب رقم تشغيلة وتاريخ صلاحية لرصيد البداية', HttpStatus.UNPROCESSABLE_ENTITY, {
              fields: { variants: 'رقم التشغيلة وتاريخ الصلاحية مطلوبان' },
            });
          }
        }
      }
    }

    {
      {
        await this.assertTaxonomy(tx, input);
        const code = Number((await nextSequence(tx, 'PRODUCT', { padding: 0, start: 1000 })).value);
        const variantSeqs = input.variants.map((_, i) => (hasVariants ? i + 1 : 0));
        const allBarcodes = input.variants.flatMap((v, i) => [
          ...(v.generateInternalBarcode ? [internalBarcode(code, variantSeqs[i]!)] : []),
          ...v.barcodes,
        ]);
        await this.assertBarcodesFree(tx, allBarcodes);

        const product = await tx.product.create({
          data: {
            code,
            nameAr: input.nameAr,
            nameEn: input.nameEn,
            categoryId: input.categoryId ?? null,
            subcategoryId: input.subcategoryId ?? null,
            brandId: input.brandId ?? null,
            hasVariants,
            salePrice: D(salePrice.toFixed(2)),
            profitPercent: profitFromPrice(cost, salePrice) ? D(profitFromPrice(cost, salePrice)!.toFixed(2)) : null,
            minStock: input.minStock,
            maxDiscountPercent: D(input.maxDiscountPercent),
            tracksExpiry: input.tracksExpiry,
            warrantyMonths: input.warrantyMonths ?? null,
            descriptionAr: input.descriptionAr,
            descriptionEn: input.descriptionEn,
            ingredientsAr: input.ingredientsAr,
            ingredientsEn: input.ingredientsEn,
            usageAr: input.usageAr,
            usageEn: input.usageEn,
            specsAr: input.specsAr,
            specsEn: input.specsEn,
            internalNotes: input.internalNotes,
            status: input.status,
            publishOnWebsite: input.publishOnWebsite,
            createdById: user.id,
          },
        });

        const location = wantsOpening ? await defaultLocation(tx) : null;
        const movements: MovementResult[] = [];
        for (const [i, v] of input.variants.entries()) {
          const seq = variantSeqs[i]!;
          const variant = await tx.productVariant.create({
            data: {
              productId: product.id,
              seq,
              isDefault: !hasVariants,
              nameAr: v.nameAr ?? (v.attributes.map((a) => a.valueAr).join(' / ') || null),
              nameEn: v.nameEn ?? (v.attributes.map((a) => a.valueEn ?? '').filter(Boolean).join(' / ') || null),
              colorHex: v.colorHex ?? null,
              salePrice: v.salePrice ? D(toMoney(v.salePrice).toFixed(2)) : null,
              avgCost: D(cost.toFixed(4)),
              attributes: { create: v.attributes.map((a) => ({ type: a.type, valueAr: a.valueAr, valueEn: a.valueEn })) },
              barcodes: {
                create: [
                  ...(v.generateInternalBarcode ? [{ value: internalBarcode(code, seq), kind: 'INTERNAL' as const }] : []),
                  ...v.barcodes.map((value) => ({ value, kind: 'ORIGINAL' as const })),
                ],
              },
            },
          });
          await tx.priceHistory.create({
            data: {
              variantId: variant.id,
              newPrice: D(toMoney(v.salePrice ?? salePrice).toFixed(2)),
              newCost: D(cost.toFixed(4)),
              reason: 'إنشاء الصنف',
              changedById: user.id,
            },
          });
          for (const o of v.openingStock) {
            movements.push(
              await applyMovement(tx, {
                variantId: variant.id,
                locationId: location!.id,
                type: 'OPENING',
                quantity: o.quantity,
                unitCost: o.unitCost ?? cost.toFixed(4),
                batch: o.batchNumber ? { batchNumber: o.batchNumber, expiryDate: o.expiryDate ?? null, productionDate: o.productionDate ?? null } : undefined,
                refType: 'PRODUCT_OPENING',
                refId: product.id,
                reason: 'رصيد بداية',
                userId: user.id,
              }),
            );
          }
        }

        // D18: opening stock → Dr Inventory / Cr Opening balances.
        const value = totalCostOf(movements);
        if (!value.isZero()) {
          await postJournal(tx, {
            branchId: location!.branchId,
            refType: 'PRODUCT_OPENING',
            refId: product.id,
            memo: `رصيد بداية الصنف ${code}`,
            createdById: user.id,
            lines: [
              { account: ACCOUNTS.INVENTORY, debit: value },
              { account: ACCOUNTS.OPENING_BALANCES, credit: value },
            ],
          });
        }

        await this.audit.record(tx, ctx, {
          action: 'product.create',
          entityType: 'Product',
          entityId: product.id,
          after: { code, nameAr: input.nameAr, salePrice: salePrice.toFixed(2), variants: input.variants.length, openingValue: value.toFixed(2) },
        });
        return product.id;
      }
    }
  }

  // ───────────────────────── read ─────────────────────────

  async get(user: AuthUser, id: string) {
    const p = await this.prisma.product.findUnique({ where: { id }, include: productInclude });
    if (!p) throw notFound('الصنف');
    const stock = await this.stockByVariant(this.prisma, p.variants.map((v) => v.id));
    const presented = this.presentWithBatches(p, user, stock);
    return presented;
  }

  private async presentWithBatches(p: ProductRow, user: AuthUser, stock: Map<string, { onHand: number; reserved: number }>) {
    const base = this.present(p, user, stock);
    const batches = await this.prisma.$queryRaw<
      { batchId: string; variantId: string; batchNumber: string; expiryDate: Date | null; productionDate: Date | null; onHand: number }[]
    >`
      SELECT b.id AS "batchId", b."variantId", b."batchNumber", b."expiryDate", b."productionDate", SUM(bb."onHand")::int AS "onHand"
      FROM batches b JOIN batch_balances bb ON bb."batchId" = b.id
      JOIN storage_locations l ON l.id = bb."locationId" AND l.condition = 'SELLABLE'
      JOIN product_variants v ON v.id = b."variantId"
      WHERE v."productId" = ${p.id}::uuid
      GROUP BY b.id HAVING SUM(bb."onHand") > 0
      ORDER BY b."expiryDate" ASC NULLS LAST`;
    return { ...base, batches };
  }

  async list(user: AuthUser, raw: z.infer<typeof listProductsSchema>) {
    const f = raw;
    const warnDays = await this.settings.get('product.expiryWarningDays');
    const where: Prisma.Sql[] = [];
    if (f.status === 'ALL') where.push(Prisma.sql`p.status <> 'ARCHIVED'`);
    else where.push(Prisma.sql`p.status = ${f.status}::"RecordStatus"`);
    if (f.q) {
      // Trigram indexes on the names + unique code + barcode (resolved once, up front) combine into one BitmapOr;
      // with a page sorted by code, PostgreSQL can also walk the code index and stop after one page.
      const like = `%${f.q}%`;
      const byCode = /^\d{1,9}$/.test(f.q) ? Prisma.sql`OR p.code = ${Number(f.q)}` : Prisma.empty;
      where.push(Prisma.sql`(p."nameAr" ILIKE ${like} OR p."nameEn" ILIKE ${like} ${byCode}
        OR p.id = ANY (ARRAY(SELECT pv."productId" FROM product_barcodes pb JOIN product_variants pv ON pv.id = pb."variantId" WHERE pb.value = ${f.q})))`);
    }
    if (f.categoryId) where.push(Prisma.sql`(p."categoryId" = ${f.categoryId}::uuid OR p."subcategoryId" = ${f.categoryId}::uuid)`);
    if (f.brandId) where.push(Prisma.sql`p."brandId" = ${f.brandId}::uuid`);
    if (f.published) where.push(Prisma.sql`p."publishOnWebsite" = ${f.published === 'true'}`);
    if (f.attribute) {
      where.push(Prisma.sql`EXISTS (SELECT 1 FROM variant_attributes va JOIN product_variants pv ON pv.id = va."variantId"
        WHERE pv."productId" = p.id AND (va."valueAr" ILIKE ${`%${f.attribute}%`} OR va."valueEn" ILIKE ${`%${f.attribute}%`}))`);
    }
    if (f.flag === 'NO_BARCODE') {
      where.push(Prisma.sql`NOT EXISTS (SELECT 1 FROM product_barcodes pb JOIN product_variants pv ON pv.id = pb."variantId" WHERE pv."productId" = p.id AND pb.kind <> 'INTERNAL')`);
    }
    if (f.flag === 'NO_COST' && user.permissions.has('products.view_cost')) {
      where.push(Prisma.sql`EXISTS (SELECT 1 FROM product_variants pv WHERE pv."productId" = p.id AND pv."avgCost" = 0)`);
    }
    if (f.flag === 'NO_IMAGE') where.push(Prisma.sql`NOT EXISTS (SELECT 1 FROM product_images pi WHERE pi."productId" = p.id)`);
    if (f.flag === 'VARIANTS') where.push(Prisma.sql`p."hasVariants"`);
    if (f.stock === 'OUT') where.push(Prisma.sql`(s.on_hand - s.reserved) <= 0`);
    if (f.stock === 'LOW') where.push(Prisma.sql`(s.on_hand - s.reserved) > 0 AND (s.on_hand - s.reserved) <= p."minStock"`);
    if (f.stock === 'OK') where.push(Prisma.sql`(s.on_hand - s.reserved) > p."minStock"`);
    if (f.expiry === 'EXPIRED') where.push(Prisma.sql`e.nearest < CURRENT_DATE`);
    if (f.expiry === 'SOON') where.push(Prisma.sql`e.nearest >= CURRENT_DATE AND e.nearest <= CURRENT_DATE + ${warnDays}::int`);
    if (f.expiry === 'OK') where.push(Prisma.sql`(e.nearest IS NULL OR e.nearest > CURRENT_DATE + ${warnDays}::int)`);

    // With a search term, sort the indexed matches ("+ 0" keeps the planner off a walk of the code index, which can
    // read most of the catalogue when the matches sit far apart). Without one, the code index gives the page directly.
    const codeKey = f.q ? Prisma.sql`(p.code + 0)` : Prisma.sql`p.code`;
    const order = {
      code: Prisma.sql`${codeKey} ASC`,
      '-code': Prisma.sql`${codeKey} DESC`,
      name: Prisma.sql`p."nameAr" ASC`,
      stock: Prisma.sql`s.on_hand ASC, p.code DESC`,
      '-stock': Prisma.sql`s.on_hand DESC, p.code DESC`,
      price: Prisma.sql`p."salePrice" ASC, p.code DESC`,
      '-price': Prisma.sql`p."salePrice" DESC, p.code DESC`,
      '-updated': Prisma.sql`p."updatedAt" DESC`,
    }[f.sort];

    // Stock and expiry are summed per product; when neither filters nor sorts, they are only computed for the page
    // (not for every match), which keeps a search over 100,000 items fast.
    const needsTotalsFirst = !!f.stock || !!f.expiry || f.sort === 'stock' || f.sort === '-stock';
    // Page and total are two separate queries so each can use its own index (code order / trigram match).
    const source = needsTotalsFirst
      ? Prisma.sql`products p`
      : Prisma.sql`(SELECT p.* FROM products p WHERE ${Prisma.join(where, ' AND ')} ORDER BY ${order} LIMIT ${f.pageSize} OFFSET ${(f.page - 1) * f.pageSize}) p`;
    const totalQuery = needsTotalsFirst
      ? Promise.resolve(null)
      : this.prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM products p WHERE ${Prisma.join(where, ' AND ')}`;
    const pageQuery = this.prisma.$queryRaw<{ id: string; total: bigint; on_hand: number; reserved: number; nearest: Date | null }[]>`
      SELECT p.id, ${needsTotalsFirst ? Prisma.sql`COUNT(*) OVER()` : Prisma.sql`0::bigint`} AS total, s.on_hand, s.reserved, e.nearest
      FROM ${source}
      LEFT JOIN LATERAL (
        SELECT COALESCE(SUM(b."onHand"), 0)::int AS on_hand, COALESCE(SUM(b."reserved"), 0)::int AS reserved
        FROM product_variants v
        JOIN inventory_balances b ON b."variantId" = v.id
        JOIN storage_locations l ON l.id = b."locationId" AND l.condition = 'SELLABLE'
        WHERE v."productId" = p.id
      ) s ON true
      LEFT JOIN LATERAL (
        SELECT MIN(bt."expiryDate") AS nearest
        FROM product_variants v
        JOIN batches bt ON bt."variantId" = v.id
        JOIN batch_balances bb ON bb."batchId" = bt.id AND bb."onHand" > 0
        JOIN storage_locations l ON l.id = bb."locationId" AND l.condition = 'SELLABLE'
        WHERE v."productId" = p.id
      ) e ON true
      ${needsTotalsFirst ? Prisma.sql`WHERE ${Prisma.join(where, ' AND ')}` : Prisma.empty}
      ORDER BY ${order}
      ${needsTotalsFirst ? Prisma.sql`LIMIT ${f.pageSize} OFFSET ${(f.page - 1) * f.pageSize}` : Prisma.empty}`;
    const [rows, counted] = await Promise.all([pageQuery, totalQuery]);
    const totalAll = counted ? Number(counted[0].n) : Number(rows[0]?.total ?? 0);

    const ids = rows.map((r) => r.id);
    const products = await this.prisma.product.findMany({ where: { id: { in: ids } }, include: productInclude });
    const byId = new Map(products.map((p) => [p.id, p]));
    const stock = await this.stockByVariant(this.prisma, products.flatMap((p) => p.variants.map((v) => v.id)));
    const today = new Date(new Date().toISOString().slice(0, 10));
    const soon = new Date(today.getTime() + warnDays * 86_400_000);

    return {
      total: totalAll,
      page: f.page,
      pageSize: f.pageSize,
      items: rows.map((r) => {
        const p = this.present(byId.get(r.id)!, user, stock);
        const available = r.on_hand - r.reserved;
        return {
          ...p,
          stockState: available <= 0 ? 'OUT' : available <= p.minStock ? 'LOW' : 'OK',
          nearestExpiry: r.nearest,
          expiryState: !r.nearest ? null : r.nearest < today ? 'EXPIRED' : r.nearest <= soon ? 'SOON' : 'OK',
        };
      }),
    };
  }

  /** Scanner lookup: any barcode (internal, original, extra) → the exact variant (R07). */
  async lookup(user: AuthUser, value: string) {
    const bc = await this.prisma.productBarcode.findUnique({ where: { value: value.trim() } });
    if (!bc) throw notFound('الباركود');
    const product = await this.prisma.product.findFirstOrThrow({ where: { variants: { some: { id: bc.variantId } } }, include: productInclude });
    const stock = await this.stockByVariant(this.prisma, product.variants.map((v) => v.id));
    const p = this.present(product, user, stock);
    return { product: p, variant: p.variants.find((v) => v.id === bc.variantId)! };
  }

  // ───────────────────────── update ─────────────────────────

  async update(user: AuthUser, ctx: AuditContext, id: string, input: z.infer<typeof updateProductSchema>) {
    await this.prisma.$transaction(async (tx) => {
      const before = await tx.product.findUnique({ where: { id }, include: { variants: true } });
      if (!before) throw notFound('الصنف');
      if (before.version !== input.version) {
        throw conflict('VERSION_MISMATCH', 'تم تعديل الصنف من مستخدم آخر، أعد تحميل الصفحة', { currentVersion: before.version });
      }
      const priceChanged = input.salePrice !== undefined && !toMoney(input.salePrice).equals(toMoney(before.salePrice.toString()));
      if (priceChanged && !user.permissions.has('products.change_price')) throw forbidden('ليس لديك صلاحية تغيير الأسعار');
      await this.assertTaxonomy(tx, {
        categoryId: input.categoryId === undefined ? before.categoryId : input.categoryId,
        subcategoryId: input.subcategoryId === undefined ? before.subcategoryId : input.subcategoryId,
        brandId: input.brandId,
      });
      if (input.tracksExpiry === false && before.tracksExpiry) {
        const tracked = await tx.batchBalance.count({ where: { onHand: { gt: 0 }, batch: { variant: { productId: id } } } });
        if (tracked) throw conflict('HAS_BATCHES', 'لا يمكن إيقاف تتبع الصلاحية والصنف له تشغيلات بها رصيد');
      }

      const { version: _v, reason, salePrice, ...fields } = input;
      // Optimistic lock: the WHERE on version makes a concurrent edit fail instead of silently overwriting.
      const res = await tx.product.updateMany({
        where: { id, version: input.version },
        data: {
          ...fields,
          ...(fields.maxDiscountPercent !== undefined ? { maxDiscountPercent: D(fields.maxDiscountPercent) } : {}),
          ...(priceChanged ? { salePrice: D(toMoney(salePrice!).toFixed(2)) } : {}),
          version: { increment: 1 },
        } as Prisma.ProductUpdateManyMutationInput,
      });
      if (res.count !== 1) throw conflict('VERSION_MISMATCH', 'تم تعديل الصنف من مستخدم آخر، أعد تحميل الصفحة');

      if (priceChanged) {
        for (const v of before.variants.filter((v) => v.salePrice === null)) {
          await tx.priceHistory.create({
            data: { variantId: v.id, oldPrice: before.salePrice, newPrice: D(toMoney(salePrice!).toFixed(2)), reason: reason ?? null, changedById: user.id },
          });
        }
      }
      await this.audit.record(tx, ctx, {
        action: priceChanged ? 'product.price_change' : 'product.update',
        entityType: 'Product',
        entityId: id,
        before: { ...before, variants: undefined },
        after: input,
        reason: reason ?? null,
      });
    });
    return this.get(user, id);
  }

  async addVariant(user: AuthUser, ctx: AuditContext, productId: string, input: z.infer<typeof variantSchema>) {
    await this.prisma.$transaction(async (tx) => {
      const p = await tx.product.findUnique({ where: { id: productId }, include: { variants: true } });
      if (!p) throw notFound('الصنف');
      if (p.variants.length >= 99) throw conflict('TOO_MANY_VARIANTS', 'الحد الأقصى 99 متغيرًا للصنف');
      if (input.openingStock.length) throw new AppError('VALIDATION_FAILED', 'رصيد المتغير الجديد يُضاف من المشتريات أو التسويات', HttpStatus.UNPROCESSABLE_ENTITY);
      // A product that had a single default variant becomes a multi-variant product; the old variant keeps its
      // id, stock and history and simply becomes variant #1.
      const def = p.variants.find((v) => v.isDefault);
      if (def) {
        await tx.productVariant.update({ where: { id: def.id }, data: { isDefault: false, seq: Math.max(1, ...p.variants.map((v) => v.seq + 1)) } });
      }
      const seq = Math.max(0, ...(await tx.productVariant.findMany({ where: { productId } })).map((v) => v.seq)) + 1;
      const barcodes = [...(input.generateInternalBarcode ? [internalBarcode(p.code, seq)] : []), ...input.barcodes];
      await this.assertBarcodesFree(tx, barcodes);
      const avg = def?.avgCost ?? p.variants[0]?.avgCost ?? D(0);
      const v = await tx.productVariant.create({
        data: {
          productId,
          seq,
          nameAr: input.nameAr ?? (input.attributes.map((a) => a.valueAr).join(' / ') || null),
          nameEn: input.nameEn,
          colorHex: input.colorHex ?? null,
          salePrice: input.salePrice ? D(toMoney(input.salePrice).toFixed(2)) : null,
          avgCost: avg,
          attributes: { create: input.attributes.map((a) => ({ type: a.type, valueAr: a.valueAr, valueEn: a.valueEn })) },
          barcodes: {
            create: [
              ...(input.generateInternalBarcode ? [{ value: internalBarcode(p.code, seq), kind: 'INTERNAL' as const }] : []),
              ...input.barcodes.map((value) => ({ value, kind: 'ORIGINAL' as const })),
            ],
          },
        },
      });
      await tx.product.update({ where: { id: productId }, data: { hasVariants: true, version: { increment: 1 } } });
      await this.audit.record(tx, ctx, { action: 'variant.create', entityType: 'ProductVariant', entityId: v.id, after: input });
    });
    return this.get(user, productId);
  }

  async updateVariant(user: AuthUser, ctx: AuditContext, variantId: string, input: z.infer<typeof updateVariantSchema>) {
    const productId = await this.prisma.$transaction(async (tx) => {
      const v = await tx.productVariant.findUnique({ where: { id: variantId }, include: { product: true, attributes: true } });
      if (!v) throw notFound('المتغير');
      const oldPrice = v.salePrice ?? v.product.salePrice;
      const newPrice = input.salePrice === undefined ? oldPrice : input.salePrice === null ? v.product.salePrice : D(toMoney(input.salePrice).toFixed(2));
      const priceChanged = !newPrice.equals(oldPrice);
      if (priceChanged && !user.permissions.has('products.change_price')) throw forbidden('ليس لديك صلاحية تغيير الأسعار');
      if (input.status === 'ARCHIVED') {
        const s = await tx.inventoryBalance.aggregate({ where: { variantId }, _sum: { onHand: true } });
        if ((s._sum.onHand ?? 0) > 0) throw conflict('HAS_STOCK', 'لا يمكن أرشفة متغير له رصيد، اعمل تسوية أولًا');
      }
      await tx.productVariant.update({
        where: { id: variantId },
        data: {
          nameAr: input.nameAr === undefined ? undefined : input.nameAr,
          nameEn: input.nameEn === undefined ? undefined : input.nameEn,
          colorHex: input.colorHex === undefined ? undefined : input.colorHex,
          salePrice: input.salePrice === undefined ? undefined : input.salePrice === null ? null : newPrice,
          status: input.status,
        },
      });
      if (input.attributes) {
        await tx.variantAttribute.deleteMany({ where: { variantId } });
        await tx.variantAttribute.createMany({
          data: input.attributes.map((a) => ({ variantId, type: a.type, valueAr: a.valueAr, valueEn: a.valueEn })),
        });
      }
      if (priceChanged) {
        await tx.priceHistory.create({ data: { variantId, oldPrice, newPrice, reason: input.reason ?? null, changedById: user.id } });
      }
      await tx.product.update({ where: { id: v.productId }, data: { version: { increment: 1 } } });
      await this.audit.record(tx, ctx, {
        action: priceChanged ? 'variant.price_change' : 'variant.update',
        entityType: 'ProductVariant',
        entityId: variantId,
        before: { nameAr: v.nameAr, salePrice: v.salePrice, status: v.status, attributes: v.attributes },
        after: input,
        reason: input.reason ?? null,
      });
      return v.productId;
    });
    return this.get(user, productId);
  }

  async addBarcode(user: AuthUser, ctx: AuditContext, variantId: string, input: z.infer<typeof addBarcodeSchema>) {
    const productId = await this.prisma.$transaction(async (tx) => {
      const v = await tx.productVariant.findUnique({ where: { id: variantId } });
      if (!v) throw notFound('المتغير');
      await this.assertBarcodesFree(tx, [input.value]);
      const b = await tx.productBarcode.create({ data: { variantId, value: input.value, kind: input.kind } });
      await this.audit.record(tx, ctx, { action: 'barcode.add', entityType: 'ProductBarcode', entityId: b.id, after: input });
      return v.productId;
    });
    return this.get(user, productId);
  }

  async removeBarcode(user: AuthUser, ctx: AuditContext, barcodeId: string) {
    const productId = await this.prisma.$transaction(async (tx) => {
      const b = await tx.productBarcode.findUnique({ where: { id: barcodeId }, include: { variant: true } });
      if (!b) throw notFound('الباركود');
      if (b.kind === 'INTERNAL') throw forbidden('لا يمكن حذف الباركود الداخلي، فهو مطبوع على الاستيكرات');
      await tx.productBarcode.delete({ where: { id: barcodeId } });
      await this.audit.record(tx, ctx, { action: 'barcode.remove', entityType: 'ProductBarcode', entityId: barcodeId, before: { value: b.value } });
      return b.variant.productId;
    });
    return this.get(user, productId);
  }

  async setArchived(user: AuthUser, ctx: AuditContext, id: string, archived: boolean) {
    await this.prisma.$transaction(async (tx) => {
      const p = await tx.product.findUnique({ where: { id } });
      if (!p) throw notFound('الصنف');
      if (archived) {
        const rows = await tx.$queryRaw<{ q: bigint | null }[]>`
          SELECT SUM(b."onHand")::bigint AS q FROM inventory_balances b JOIN product_variants v ON v.id = b."variantId"
          WHERE v."productId" = ${id}::uuid`;
        if (Number(rows[0]?.q ?? 0) > 0) throw conflict('HAS_STOCK', 'لا يمكن أرشفة صنف له رصيد، اعمل تسوية أولًا');
      }
      await tx.product.update({
        where: { id },
        data: { status: archived ? 'ARCHIVED' : 'INACTIVE', publishOnWebsite: archived ? false : p.publishOnWebsite, version: { increment: 1 } },
      });
      await this.audit.record(tx, ctx, { action: archived ? 'product.archive' : 'product.restore', entityType: 'Product', entityId: id });
    });
    return this.get(user, id);
  }

  async bulkUpdate(user: AuthUser, ctx: AuditContext, input: z.infer<typeof bulkUpdateSchema>) {
    if (input.price && !user.permissions.has('products.change_price')) throw forbidden('ليس لديك صلاحية تغيير الأسعار');
    return this.prisma.$transaction(
      async (tx) => {
        await this.assertTaxonomy(tx, input.set);
        const products = await tx.product.findMany({ where: { id: { in: input.productIds } }, include: { variants: true } });
        let changedPrices = 0;
        for (const p of products) {
          const data: Prisma.ProductUpdateInput = { ...input.set, version: { increment: 1 } };
          if (input.price) {
            const apply = (old: Prisma.Decimal) => {
              const o = dec(old.toString());
              const v = dec(input.price!.value);
              const next = {
                SET: v,
                INCREASE_PERCENT: o.times(v.dividedBy(100).plus(1)),
                DECREASE_PERCENT: o.times(dec(1).minus(v.dividedBy(100))),
                INCREASE_AMOUNT: o.plus(v),
                DECREASE_AMOUNT: o.minus(v),
              }[input.price!.mode];
              const m = toMoney(next);
              if (m.isNegative()) throw conflict('NEGATIVE_PRICE', `السعر الناتج للصنف ${p.code} سالب`);
              return D(m.toFixed(2));
            };
            const newProductPrice = apply(p.salePrice);
            data.salePrice = newProductPrice;
            for (const v of p.variants) {
              const old = v.salePrice ?? p.salePrice;
              const next = v.salePrice ? apply(v.salePrice) : newProductPrice;
              if (v.salePrice) await tx.productVariant.update({ where: { id: v.id }, data: { salePrice: next } });
              if (!next.equals(old)) {
                await tx.priceHistory.create({ data: { variantId: v.id, oldPrice: old, newPrice: next, reason: input.reason ?? 'تعديل جماعي', changedById: user.id } });
                changedPrices++;
              }
            }
          }
          await tx.product.update({ where: { id: p.id }, data });
        }
        await this.audit.record(tx, ctx, {
          action: input.price ? 'product.bulk_price_change' : 'product.bulk_update',
          entityType: 'Product',
          after: input,
          reason: input.reason ?? null,
        });
        return { updated: products.length, changedPrices };
      },
      { timeout: 60_000 },
    );
  }

  async movements(productId: string, page: number, pageSize: number) {
    const where: Prisma.InventoryMovementWhereInput = { variant: { productId } };
    const [total, rows] = await Promise.all([
      this.prisma.inventoryMovement.count({ where }),
      this.prisma.inventoryMovement.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          variant: { select: { nameAr: true, seq: true } },
          location: { select: { name: true } },
          batch: { select: { batchNumber: true, expiryDate: true } },
        },
      }),
    ]);
    const userIds = [...new Set(rows.map((r) => r.userId).filter((v): v is string => !!v))];
    const users = new Map((await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
    return { total, page, pageSize, items: rows.map((r) => ({ ...r, userName: r.userId ? users.get(r.userId) ?? null : null })) };
  }

  async priceHistory(productId: string) {
    const rows = await this.prisma.priceHistory.findMany({
      where: { variant: { productId } },
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: { variant: { select: { nameAr: true, seq: true } } },
    });
    const userIds = [...new Set(rows.map((r) => r.changedById).filter((v): v is string => !!v))];
    const users = new Map((await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, displayName: true } })).map((u) => [u.id, u.displayName]));
    return rows.map((r) => ({ ...r, userName: r.changedById ? users.get(r.changedById) ?? null : null }));
  }
}
