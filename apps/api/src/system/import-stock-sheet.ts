/**
 * Applies a newer "بحث الاصناف" sheet from the old system to an ERP that already has its opening stock.
 *
 *   node apps/api/dist/system/import-stock-sheet.js "<file.csv|xlsx>" [--skip 4444] [--commit]
 *
 * - Without --commit: report only.
 * - Existing items: sale price follows the sheet; quantity differences are posted as one approved stock count
 *   (movements + journal), never as direct balance edits. Negative quantities count as 0.
 * - Items with colours keep their stock (the sheet holds one number for all colours).
 * - Items whose reserved pieces exceed the new quantity are left alone and listed.
 * - New items are created with the sheet's code, name and price but WITHOUT stock: this sheet has no purchase cost.
 *   They have no movements, so `import-old-system` can still load their stock and cost from a full export.
 * - Items missing from the sheet are not touched. Rows without a name or price are skipped.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import ExcelJS from 'exceljs';
import { AppModule } from '../app';
import { AuditService } from '../audit/audit.service';
import type { AuthUser } from '../auth/auth.types';
import { StocktakeService } from '../inventory/stocktake.service';
import { defaultLocation } from '../inventory/inventory.engine';
import { PrismaService } from '../prisma/prisma.service';

const D = (n: number) => new Prisma.Decimal(n.toFixed(2));

async function readSheet(file: string) {
  const wb = new ExcelJS.Workbook();
  // Keep CSV cells as text: ExcelJS would otherwise guess dates and numbers.
  if (/\.csv$/i.test(file)) await wb.csv.readFile(file, { map: (v: unknown) => v });
  else await wb.xlsx.readFile(file);
  const ws = wb.worksheets[0]!;
  const text = (r: number, c: number) => ws.getRow(r).getCell(c).text.replace(/^\ufeff/, '').trim();
  const col = (name: string) => {
    for (let c = 1; c <= ws.columnCount; c++) if (text(1, c) === name) return c;
    throw new Error(`Column "${name}" not found in ${basename(file)}`);
  };
  const [code, name, price, qty] = [col('رقم الصنف'), col('اسم الصنف'), col('قطاعي'), col('الكميه الحاليه')];
  const items: { code: number; name: string; price: number; qty: number }[] = [];
  const problems: string[] = [];
  const seen = new Set<number>();
  for (let r = 2; r <= ws.rowCount; r++) {
    if (!text(r, code) && !text(r, name)) continue;
    const it = { code: Number(text(r, code)), name: text(r, name).replace(/\s+/g, ' '), price: Number(text(r, price)), qty: Number(text(r, qty) || 'x') };
    if (!Number.isInteger(it.code) || it.code <= 0 || seen.has(it.code)) problems.push(`row ${r}: bad or repeated code "${text(r, code)}"`);
    else if (!it.name || !(it.price > 0)) problems.push(`row ${r} (${it.code}): no name or price`);
    else if (!Number.isInteger(it.qty) || Math.abs(it.qty) > 1_000_000) problems.push(`row ${r} (${it.code}): bad quantity "${text(r, qty)}"`);
    else items.push(it);
    seen.add(it.code);
  }
  return { items, problems };
}

async function main() {
  const args = process.argv.slice(2);
  const file = args.find((a) => /\.(csv|xlsx)$/i.test(a));
  if (!file || !existsSync(file)) throw new Error('Usage: import-stock-sheet "<file.csv|xlsx>" [--skip 4444] [--commit]');
  const commit = args.includes('--commit');
  const skipAt = args.indexOf('--skip');
  const skip = new Set(skipAt < 0 ? [] : (args[skipAt + 1] ?? '').split(',').map(Number));
  const { items: all, problems } = await readSheet(resolve(file));
  const items = all.filter((i) => !skip.has(i.code));

  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    const prisma = app.get(PrismaService);
    const audit = app.get(AuditService);
    const stocktakes = app.get(StocktakeService);
    const db = await prisma.$queryRaw<{ name: string }[]>`SELECT current_database()::text AS name`;
    const owner = await prisma.user.findFirst({ where: { roles: { some: { role: { key: 'SUPER_ADMIN' } } } }, orderBy: { createdAt: 'asc' } });
    if (!owner) throw new Error('Finish first-time setup in the ERP before importing');
    const location = await prisma.$transaction((tx) => defaultLocation(tx));

    const products = await prisma.product.findMany({
      where: { code: { in: items.map((i) => i.code) } },
      select: {
        id: true,
        code: true,
        hasVariants: true,
        salePrice: true,
        variants: { select: { id: true, seq: true, avgCost: true, _count: { select: { movements: true } }, balances: { where: { locationId: location.id }, select: { onHand: true, reserved: true } } } },
      },
    });
    const byCode = new Map(products.map((p) => [p.code, p]));
    const usedBarcodes = new Set(
      (await prisma.productBarcode.findMany({ where: { value: { in: items.map((i) => String(i.code)) } }, select: { value: true } })).map((b) => b.value),
    );

    const created = items.filter((i) => !byCode.has(i.code));
    const priced = items.filter((i) => byCode.has(i.code) && !byCode.get(i.code)!.salePrice.equals(D(i.price)));
    const counts: { variantId: string; quantity: number }[] = [];
    const reserved: string[] = [];
    const colours: number[] = [];
    const waitingForCost: number[] = [];
    for (const it of items) {
      const p = byCode.get(it.code);
      if (!p) continue;
      const v = p.variants.find((x) => x.seq === 0);
      if (p.hasVariants || !v) {
        colours.push(it.code);
        continue;
      }
      const target = Math.max(0, it.qty);
      const bal = v.balances[0] ?? { onHand: 0, reserved: 0 };
      if (target === bal.onHand) continue;
      // Never bring pieces in at cost 0: these wait for a sheet with the purchase cost (import-old-system).
      if (v.avgCost.isZero() && v._count.movements === 0) {
        waitingForCost.push(it.code);
        continue;
      }
      if (target < bal.reserved) reserved.push(`${it.code}: on hand ${bal.onHand}, reserved ${bal.reserved}, sheet ${it.qty}`);
      else counts.push({ variantId: v.id, quantity: target });
    }
    console.log(
      JSON.stringify({ db: db[0]!.name, commit, rows: all.length, new: created.length, prices: priced.length, quantities: counts.length, waitingForCost: waitingForCost.length, colours, reserved, problems }, null, 1),
    );
    if (!commit) return;

    const runId = randomUUID();
    await prisma.$transaction(
      async (tx) => {
        for (const it of priced) {
          const p = byCode.get(it.code)!;
          await tx.product.update({ where: { id: p.id }, data: { salePrice: D(it.price) } });
          const v = p.variants.find((x) => x.seq === 0) ?? p.variants[0];
          if (v) {
            await tx.priceHistory.create({ data: { variantId: v.id, oldPrice: p.salePrice, newPrice: D(it.price), reason: 'تحديث من شيت السيستم القديم', changedById: owner.id } });
          }
        }
        for (const it of created) {
          const p = await tx.product.create({
            data: {
              code: it.code,
              nameAr: it.name,
              salePrice: D(it.price),
              publishOnWebsite: false,
              internalNotes: `من شيت السيستم القديم (${basename(file)}) من غير سعر شراء ولا كمية`,
              createdById: owner.id,
              variants: {
                create: {
                  seq: 0,
                  isDefault: true,
                  avgCost: D(0),
                  barcodes: usedBarcodes.has(String(it.code)) ? undefined : { create: [{ value: String(it.code), kind: 'INTERNAL' }] },
                },
              },
            },
            select: { variants: { select: { id: true } } },
          });
          await tx.priceHistory.create({ data: { variantId: p.variants[0]!.id, newPrice: D(it.price), reason: 'استيراد من شيت السيستم القديم', changedById: owner.id } });
        }
        const max = await tx.product.aggregate({ _max: { code: true } });
        const next = Math.max(1000, (max._max.code ?? 999) + 1);
        await tx.$executeRaw`
          INSERT INTO document_sequences ("key", "prefix", "nextValue", "padding") VALUES ('PRODUCT', '', ${next}, 0)
          ON CONFLICT ("key") DO UPDATE SET "nextValue" = GREATEST(document_sequences."nextValue", ${next})`;
        await audit.record(tx, { userId: owner.id }, {
          action: 'product.import_stock_sheet',
          entityType: 'Product',
          entityId: runId,
          after: { file: basename(file), created: created.length, prices: priced.length, quantities: counts.length },
        });
      },
      { timeout: 120_000 },
    );

    if (counts.length) {
      const user = { id: owner.id, isSuperAdmin: true, branches: [{ id: location.branchId }], permissions: new Set() } as unknown as AuthUser;
      const ctx = { userId: owner.id };
      const st = await stocktakes.create(user, ctx, { locationId: location.id, scope: 'PARTIAL', categoryIds: [], brandIds: [], notes: `كميات شيت السيستم القديم: ${basename(file)}` });
      try {
        for (const c of counts) await stocktakes.count(user, st.id, { variantId: c.variantId, mode: 'SET', quantity: c.quantity });
        await stocktakes.submit(user, ctx, st.id);
        console.log('Stock count', st.number, await stocktakes.approve(user, ctx, st.id, { uncountedAsZero: false, reason: 'شيت السيستم القديم' }));
      } catch (e) {
        await stocktakes.cancel(ctx, st.id); // nothing was posted: do not leave an open count blocking the shop
        throw e;
      }
    }
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
