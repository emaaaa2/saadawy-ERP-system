/**
 * Imports the website catalogue (pulled by scripts/website-pull.mjs) into the ERP — products only, no stock, no money.
 *
 *   npm run import:website            (after `node scripts/website-pull.mjs <site-repo>`)
 *
 * Rules (approved 2026-12-03):
 * - The website SKU becomes the ERP product code, and the default barcode is that same number, so shop labels keep working.
 * - Safety net: if a SKU ever appears on more than one website row, they become ONE product (the row with the most data
 *   wins). The pull pages by id, so the same row is never read twice.
 * - Categories / subcategories / brands are created once by name. Colours become variants (code + 01, 02…).
 * - Sale price = website price. Purchase cost is unknown on the website: average cost starts at 0 and NO opening stock is
 *   entered — quantities come later with real costs (stocktake / opening sheet). The website stock is saved to
 *   .local/website-import/website-stock.csv for that step.
 * - Photos are copied into the ERP storage. Re-running is safe: codes that already exist are skipped.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import { AppModule } from '../app';
import { AuditService } from '../audit/audit.service';
import { env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';

type Tx = Prisma.TransactionClient;
interface SiteProduct {
  id: string;
  sku: string | number;
  name: string;
  name_en: string | null;
  description: string | null;
  description_en: string | null;
  usage_info: string | null;
  usage_info_en: string | null;
  price: number | string;
  sale_price: number | string | null;
  category: string | null;
  subcategory: string | null;
  brand: string | null;
  image: string | null;
  images: string[] | null;
  has_photo: boolean;
  has_variants: boolean;
  stock: number;
  created_at: string;
}
interface SiteVariant {
  id: string;
  product_id: string;
  name: string;
  name_en: string | null;
  color: string | null;
  image: string | null;
  stock: number;
  position: number;
}
interface SubLabel {
  value: string;
  label: string;
  labelAr: string;
}
interface SiteData {
  pulledAt: string;
  products: SiteProduct[];
  variants: SiteVariant[];
  settings: { categories?: Record<string, { nameAr?: string; nameEn?: string }>; subcategories?: Record<string, SubLabel[]> } | null;
  labels: { categoriesAr: Record<string, string>; categoriesEn: Record<string, string>; subcategoryDefaults: Record<string, SubLabel[]> };
}

const ROOT = resolve(__dirname, '../../../..');
const DIR = join(ROOT, '.local', 'website-import');
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const fileOf = (u: string) => decodeURIComponent(new URL(u).pathname.split('/').pop()!).replace(/[^\w.-]/g, '_');
const clean = (s: string | null | undefined) => (s && s.trim() ? s.trim().replace(/\s+/g, ' ') : null);

/** "Rose Gold – روز جولد" / "بي بي روز _BB ROSE" → Arabic + English parts when both are present. */
export function splitBrand(raw: string): { nameAr: string; nameEn: string | null } {
  const name = raw.trim().replace(/\s+/g, ' ');
  const parts = name.split(/\s*[–—_|]\s*|\s+-\s+/).filter(Boolean);
  const ar = parts.find((p) => /[؀-ۿ]/.test(p));
  const en = parts.find((p) => /[A-Za-z]/.test(p) && !/[؀-ۿ]/.test(p));
  if (parts.length >= 2 && ar && en) return { nameAr: name, nameEn: en };
  return { nameAr: name, nameEn: /[؀-ۿ]/.test(name) ? null : name };
}

/** Of the identical copies the website holds for one SKU, keep the one carrying the most information. */
function pickBest(rows: SiteProduct[], variantsOf: Map<string, SiteVariant[]>) {
  const score = (p: SiteProduct) =>
    (variantsOf.get(p.id)?.length ? 100 : 0) + (p.has_photo ? 50 : 0) + (p.images?.length ?? 0) * 5 + (p.name_en ? 2 : 0) + (p.description ? 1 : 0);
  return [...rows].sort((a, b) => score(b) - score(a) || a.created_at.localeCompare(b.created_at))[0]!;
}

async function main() {
  const file = join(DIR, 'site-data.json');
  if (!existsSync(file)) throw new Error(`Run first: node scripts/website-pull.mjs <path-to-saadawy-store>  (missing ${file})`);
  const data = JSON.parse(readFileSync(file, 'utf8')) as SiteData;
  const variantsOf = new Map<string, SiteVariant[]>();
  for (const v of data.variants) variantsOf.set(v.product_id, [...(variantsOf.get(v.product_id) ?? []), v].sort((a, b) => a.position - b.position));

  const bySku = new Map<number, SiteProduct[]>();
  const rejected: string[] = [];
  for (const p of data.products) {
    const code = Number(p.sku);
    if (!Number.isInteger(code) || code <= 0) {
      rejected.push(`${p.sku} ${p.name}: كود غير رقمي`);
      continue;
    }
    if (!(Number(p.price) >= 0)) {
      rejected.push(`${p.sku} ${p.name}: سعر غير صحيح`);
      continue;
    }
    bySku.set(code, [...(bySku.get(code) ?? []), p]);
  }
  const merged = [...bySku.entries()].sort((a, b) => a[0] - b[0]).map(([code, rows]) => ({ code, p: pickBest(rows, variantsOf), copies: rows.length }));

  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  const prisma = app.get(PrismaService);
  const audit = app.get(AuditService);
  try {
    const owner = await prisma.user.findFirst({ where: { roles: { some: { role: { key: 'SUPER_ADMIN' } } } }, orderBy: { createdAt: 'asc' } });
    if (!owner) throw new Error('Finish first-time setup in the ERP before importing');
    const ctx = { userId: owner.id };

    // ── taxonomy ──
    const catName = (slug: string) => ({
      nameAr: data.settings?.categories?.[slug]?.nameAr || data.labels.categoriesAr[slug] || slug,
      nameEn: data.settings?.categories?.[slug]?.nameEn || data.labels.categoriesEn[slug] || slug,
    });
    const subName = (cat: string, slug: string) => {
      const s = (data.settings?.subcategories?.[cat] ?? []).find((x) => x.value === slug) ?? (data.labels.subcategoryDefaults[cat] ?? []).find((x) => x.value === slug);
      if (s) return { nameAr: s.labelAr, nameEn: s.label };
      if (slug === 'other') return { nameAr: 'أخرى', nameEn: 'Other' };
      const en = slug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
      return { nameAr: en, nameEn: en };
    };
    const categoryId = new Map<string, string>();
    const subcategoryId = new Map<string, string>();
    const upsertCategory = async (nameAr: string, nameEn: string, parentId: string | null, sortOrder: number) =>
      (await prisma.category.findFirst({ where: { nameAr, parentId } }))?.id ??
      (await prisma.category.create({ data: { nameAr, nameEn, parentId, sortOrder } })).id;
    const cats = [...new Set(merged.map((m) => m.p.category).filter((c): c is string => !!c))];
    for (const [i, slug] of cats.entries()) {
      const n = catName(slug);
      categoryId.set(slug, await upsertCategory(n.nameAr, n.nameEn, null, i));
    }
    const subs = [...new Set(merged.filter((m) => m.p.category && m.p.subcategory).map((m) => `${m.p.category}/${m.p.subcategory}`))];
    for (const [i, key] of subs.entries()) {
      const [cat, slug] = key.split('/') as [string, string];
      const n = subName(cat, slug);
      subcategoryId.set(key, await upsertCategory(n.nameAr, n.nameEn, categoryId.get(cat)!, i));
    }

    // ── brands (same name in any letter case = one brand) ──
    const brandId = new Map<string, string>();
    const existingBrands = await prisma.brand.findMany();
    for (const b of existingBrands) brandId.set(b.nameAr.toLowerCase(), b.id);
    for (const raw of new Set(merged.map((m) => clean(m.p.brand)).filter((b): b is string => !!b))) {
      const key = raw.toLowerCase();
      if (brandId.has(key)) continue;
      const { nameAr, nameEn } = splitBrand(raw);
      brandId.set(key, (await prisma.brand.create({ data: { nameAr, nameEn } })).id);
    }

    // ── products ──
    const existingCodes = new Set((await prisma.product.findMany({ select: { code: true } })).map((p) => p.code));
    const storageRoot = resolve(env().STORAGE_DIR);
    const copyImage = (url: string, productId: string): string | null => {
      const src = join(DIR, 'images', fileOf(url));
      const ext = extname(src).toLowerCase();
      if (!existsSync(src) || !IMAGE_EXT.has(ext)) return null;
      const relative = join('products', productId, `${randomUUID()}${ext === '.jpeg' ? '.jpg' : ext}`);
      const target = resolve(storageRoot, relative);
      if (!target.startsWith(storageRoot + sep)) return null;
      mkdirSync(resolve(target, '..'), { recursive: true });
      copyFileSync(src, target);
      return relative.split(sep).join('/');
    };

    let created = 0;
    let skipped = 0;
    let images = 0;
    let withVariants = 0;
    const stockRows: string[] = ['code,barcode,name,variant,website_stock'];
    const todo = merged.filter((m) => {
      if (existingCodes.has(m.code)) skipped++;
      return !existingCodes.has(m.code);
    });
    for (let i = 0; i < todo.length; i += 100) {
      const batch = todo.slice(i, i + 100);
      await prisma.$transaction(
        async (tx: Tx) => {
          for (const { code, p } of batch) {
            const vs = variantsOf.get(p.id) ?? [];
            const hasVariants = vs.length > 0;
            const product = await tx.product.create({
              data: {
                code,
                nameAr: clean(p.name) ?? String(code),
                nameEn: clean(p.name_en),
                categoryId: p.category ? (categoryId.get(p.category) ?? null) : null,
                subcategoryId: p.category && p.subcategory ? (subcategoryId.get(`${p.category}/${p.subcategory}`) ?? null) : null,
                brandId: clean(p.brand) ? (brandId.get(clean(p.brand)!.toLowerCase()) ?? null) : null,
                hasVariants,
                salePrice: new Prisma.Decimal(Number(p.price).toFixed(2)),
                descriptionAr: clean(p.description),
                descriptionEn: clean(p.description_en),
                usageAr: clean(p.usage_info),
                usageEn: clean(p.usage_info_en),
                publishOnWebsite: p.has_photo,
                internalNotes: `مستورد من الموقع ${data.pulledAt.slice(0, 10)}`,
                createdById: owner.id,
              },
            });
            // Photos (only ones the store actually has).
            const urls = p.has_photo ? (p.images?.length ? p.images : p.image ? [p.image] : []) : [];
            const pathByUrl = new Map<string, string>();
            let sort = 0;
            for (const u of urls) {
              const path = copyImage(u, product.id);
              if (!path) continue;
              pathByUrl.set(u, path);
              await tx.productImage.create({ data: { productId: product.id, path, isPrimary: sort === 0, sortOrder: sort++ } });
              images++;
            }
            const variantRows = hasVariants
              ? vs.map((v, n) => ({ seq: n + 1, nameAr: clean(v.name), nameEn: clean(v.name_en), color: v.color && /^#[0-9a-f]{6}$/i.test(v.color) ? v.color : null, image: v.image, stock: v.stock }))
              : [{ seq: 0, nameAr: null, nameEn: null, color: null, image: null, stock: p.stock }];
            for (const v of variantRows) {
              let imagePath: string | null = null;
              if (v.image) {
                imagePath = pathByUrl.get(v.image) ?? copyImage(v.image, product.id);
                if (imagePath && !pathByUrl.has(v.image)) {
                  pathByUrl.set(v.image, imagePath);
                  await tx.productImage.create({ data: { productId: product.id, path: imagePath, isPrimary: sort === 0, sortOrder: sort++ } });
                  images++;
                }
              }
              const barcode = v.seq === 0 ? String(code) : `${code}${String(v.seq).padStart(2, '0')}`;
              const variant = await tx.productVariant.create({
                data: {
                  productId: product.id,
                  seq: v.seq,
                  isDefault: v.seq === 0,
                  nameAr: v.nameAr,
                  nameEn: v.nameEn,
                  colorHex: v.color,
                  imagePath,
                  avgCost: new Prisma.Decimal(0),
                  attributes: v.seq ? { create: [{ type: 'COLOR', valueAr: v.nameAr ?? String(v.seq), valueEn: v.nameEn }] } : undefined,
                  barcodes: { create: [{ value: barcode, kind: 'INTERNAL' }] },
                },
              });
              await tx.priceHistory.create({ data: { variantId: variant.id, newPrice: product.salePrice, newCost: new Prisma.Decimal(0), reason: 'استيراد من الموقع', changedById: owner.id } });
              const csv = (s: string) => `"${s.replace(/"/g, '""')}"`;
              stockRows.push([code, barcode, csv(product.nameAr), csv(v.nameAr ?? ''), v.stock ?? 0].join(','));
            }
            if (hasVariants) withVariants++;
            created++;
          }
        },
        { timeout: 120_000 },
      );
      console.log(`  ${Math.min(i + 100, todo.length)} / ${todo.length}`);
    }

    // Next new product continues after the highest website code.
    const max = await prisma.product.aggregate({ _max: { code: true } });
    const next = Math.max(1000, (max._max.code ?? 999) + 1);
    await prisma.$executeRaw`
      INSERT INTO document_sequences ("key", "prefix", "nextValue", "padding") VALUES ('PRODUCT', '', ${next}, 0)
      ON CONFLICT ("key") DO UPDATE SET "nextValue" = GREATEST(document_sequences."nextValue", ${next})`;

    // ── link colours to their website rows (phase 16 sync), also for products imported before ──
    // ERP colour n (seq) = the website colour at position n of the chosen website row. Never overwrites a link.
    let linked = 0;
    for (const { code, p } of merged) {
      const vs = variantsOf.get(p.id) ?? [];
      if (!vs.length) continue;
      const erp = await prisma.productVariant.findMany({ where: { product: { code }, seq: { gt: 0 } }, orderBy: { seq: 'asc' }, select: { id: true, seq: true, websiteVariantId: true } });
      for (const v of erp) {
        const site = vs[v.seq - 1];
        if (!site || v.websiteVariantId) continue;
        const taken = await prisma.productVariant.findUnique({ where: { websiteVariantId: site.id } });
        if (taken) continue;
        await prisma.productVariant.update({ where: { id: v.id }, data: { websiteVariantId: site.id } });
        linked++;
      }
    }

    const summary = {
      linkedColours: linked,
      pulledAt: data.pulledAt,
      websiteRows: data.products.length,
      duplicatesMerged: merged.filter((m) => m.copies > 1).length,
      created,
      skippedExisting: skipped,
      rejected: rejected.length,
      withVariants,
      images,
      categories: cats.length,
      subcategories: subs.length,
      brands: brandId.size - existingBrands.length,
      nextProductCode: next,
    };
    await prisma.$transaction((tx: Tx) => audit.record(tx, ctx, { action: 'product.import_website', entityType: 'Product', after: { ...summary, rejectedRows: rejected.slice(0, 50) } }));
    writeFileSync(join(DIR, 'website-stock.csv'), '﻿' + stockRows.join('\r\n'));
    if (rejected.length) writeFileSync(join(DIR, 'rejected.txt'), rejected.join('\n'));
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
