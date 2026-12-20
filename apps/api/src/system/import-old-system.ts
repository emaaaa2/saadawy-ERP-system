/**
 * Opening stock from the shop's old system ("بحث الاصناف" Excel export): quantity, purchase cost, sale price, minimum
 * stock and the original (manufacturer) barcode of every item.
 *
 *   npm run import:old-system -- "<file.xlsx>"                    report only, writes nothing
 *   npm run import:old-system -- "<file.xlsx>" --commit           imports
 *       [--skip 4444,…]       item numbers that are not goods (e.g. a shipping-fee item)
 *       [--choices <file>]    duplicate-barcode sheet with "آه" next to the item that owns each barcode
 *                             (default: "باركود-متكرر.xlsx" next to the export, when present)
 *
 * Rules (approved 2026-12-18):
 * - Old item number = ERP product code (the website import used the same numbers). Items the ERP does not have yet are
 *   created with that same code, and new products then continue after the highest code.
 * - Current quantity > 0 → one OPENING movement at the old purchase cost (sets the average cost), and one journal per
 *   batch of 100 items, in the same transaction: Dr Inventory 1200 / Cr Opening balances 3100 (D18). Zero or negative → no stock (counted later);
 *   the cost is still recorded as the average cost.
 * - Products with colours get no stock: the old system holds one quantity for all colours. They are listed for a count.
 * - Sale price and minimum stock follow the old system (that is what the shop sells at).
 * - The original barcode is added next to the internal one when it is used by one item only, or when the choices sheet
 *   says which item owns it. Barcodes already in the ERP are never moved.
 * - Re-running is safe: an item whose variant already has any stock movement keeps its stock, cost and price (only a
 *   missing original barcode is added).
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import ExcelJS from 'exceljs';
import { AppModule } from '../app';
import { AuditService } from '../audit/audit.service';
import { ACCOUNTS, postJournal } from '../finance/ledger';
import { applyMovement, defaultLocation, totalCostOf, type MovementResult } from '../inventory/inventory.engine';
import { PrismaService } from '../prisma/prisma.service';

type Tx = Prisma.TransactionClient;
const D = (n: number | string) => new Prisma.Decimal(n);

interface OldItem {
  row: number;
  code: number;
  barcode: string;
  name: string;
  cost: number;
  price: number;
  qty: number;
  min: number;
  notes: string | null;
}

/** Arabic header spellings vary (ه/ة، ى/ي، spaces). */
const norm = (s: string) => s.replace(/\s+/g, '').replace(/[ةه]/g, 'ه').replace(/[ىي]/g, 'ي').replace(/[أإآ]/g, 'ا');
const COLUMNS = {
  code: ['رقم الصنف'],
  barcode: ['الكود الاصلى', 'الباركود'],
  name: ['اسم الصنف'],
  cost: ['سعر الشراء'],
  price: ['قطاعي', 'سعر البيع'],
  qty: ['الكميه الحاليه'],
  min: ['الحد الادنى'],
  notes: ['الملاحظات'],
} as const;

function cellText(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    if (v instanceof Date) return v.toISOString();
    if ('result' in v && v.result !== undefined) return cellText(v.result as ExcelJS.CellValue);
    if ('richText' in v) return v.richText.map((t) => t.text).join('');
    if ('text' in v) return String(v.text);
    return '';
  }
  return String(v).trim();
}

/** A barcode worth adding. Leading quote/dot marks (Excel's "keep as text" ’ or ', sometimes after a stray dot) are dropped. */
const cleanBarcode = (s: string) => {
  const v = s.trim().replace(/^[.'’‘`\s]+/, '');
  return /^[0-9A-Za-z()\-]{4,64}$/.test(v) ? v : null;
};

async function readOld(file: string) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.worksheets[0]!;
  const header = ws.getRow(1);
  const col: Partial<Record<keyof typeof COLUMNS, number>> = {};
  header.eachCell((c, i) => {
    const h = norm(cellText(c.value));
    for (const [key, names] of Object.entries(COLUMNS)) if (names.some((n) => norm(n) === h)) col[key as keyof typeof COLUMNS] ??= i;
  });
  for (const key of ['code', 'name', 'cost', 'price', 'qty'] as const) {
    if (!col[key]) throw new Error(`Column "${COLUMNS[key][0]}" not found in the first row of ${basename(file)}`);
  }
  const items: OldItem[] = [];
  const problems: string[] = [];
  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const get = (k: keyof typeof COLUMNS) => (col[k] ? cellText(row.getCell(col[k]!).value) : '');
    if (!get('code') && !get('name')) continue;
    const code = Number(get('code'));
    const nums = { cost: Number(get('cost') || 0), price: Number(get('price') || 0), qty: Number(get('qty') || 0), min: Number(get('min') || 0) };
    if (!Number.isInteger(code) || code <= 0) problems.push(`سطر ${r}: رقم الصنف "${get('code')}" مش رقم صحيح`);
    else if (Object.values(nums).some((n) => !Number.isFinite(n))) problems.push(`سطر ${r} (${code}): رقم مش صحيح في السعر أو الكمية`);
    else if (!Number.isInteger(nums.qty)) problems.push(`سطر ${r} (${code}): الكمية ${nums.qty} مش عدد صحيح`);
    else if (nums.cost < 0 || nums.price < 0) problems.push(`سطر ${r} (${code}): سعر بالسالب`);
    else if (Math.abs(nums.qty) > 1_000_000) problems.push(`سطر ${r} (${code}): الكمية ${nums.qty} كبيرة بشكل غير منطقي`);
    else {
      let min = Math.max(0, Math.trunc(nums.min));
      if (min > 100_000) {
        problems.push(`سطر ${r} (${code}): الحد الأدنى ${nums.min} غير منطقي (غالبًا باركود في العمود الغلط)، اتحط صفر والصنف اتنقل عادي`);
        min = 0;
      }
      items.push({ row: r, code, barcode: get('barcode'), name: get('name').replace(/\s+/g, ' '), ...nums, min, notes: get('notes') || null });
    }
  }
  const seen = new Set<number>();
  for (const it of items) {
    if (seen.has(it.code)) problems.push(`رقم الصنف ${it.code} متكرر في الملف`);
    seen.add(it.code);
  }
  return { items: items.filter((it, i) => items.findIndex((x) => x.code === it.code) === i), problems };
}

/** Duplicate-barcode sheet: barcode in column 2 (blank on continuation rows), item number in 4, "آه" in the last column. */
async function readChoices(file: string) {
  const owner = new Map<string, number>();
  if (!existsSync(file)) return owner;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.worksheets[0]!;
  let barcode = '';
  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    barcode = cellText(row.getCell(2).value) || barcode;
    const code = Number(cellText(row.getCell(4).value));
    const yes = /^(آه|اه|ايوه|نعم|yes|y|✓|✔)$/i.test(cellText(row.getCell(ws.columnCount).value));
    if (barcode && yes && Number.isInteger(code)) owner.set(barcode, owner.has(barcode) ? -1 : code); // two "yes" = undecided
  }
  return owner;
}

async function main() {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--') && /\.xlsx$/i.test(a));
  if (!file || !existsSync(file)) throw new Error('Usage: npm run import:old-system -- "<file.xlsx>" [--commit] [--skip 4444] [--choices <file>]');
  const commit = args.includes('--commit');
  const opt = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const skip = new Set((opt('--skip') ?? '').split(',').map((s) => Number(s.trim())).filter(Boolean));
  const choicesFile = resolve(opt('--choices') ?? join(dirname(resolve(file)), 'باركود-متكرر.xlsx'));

  const { items: all, problems } = await readOld(resolve(file));
  const items = all.filter((it) => !skip.has(it.code));
  const choices = await readChoices(choicesFile);

  // Which original barcode goes to which item.
  const usersOf = new Map<string, number[]>();
  for (const it of items) {
    const b = cleanBarcode(it.barcode);
    if (b && b !== String(it.code)) usersOf.set(b, [...(usersOf.get(b) ?? []), it.code]);
  }
  const barcodeFor = new Map<number, string>();
  const undecided: string[] = [];
  for (const [b, codes] of usersOf) {
    if (codes.length === 1) barcodeFor.set(codes[0]!, b);
    else if (choices.get(b) && codes.includes(choices.get(b)!)) barcodeFor.set(choices.get(b)!, b);
    else undecided.push(`${b}: ${codes.join('، ')}`);
  }
  const badBarcodes = items.filter((it) => it.barcode && !cleanBarcode(it.barcode)).map((it) => `${it.code}: "${it.barcode}"`);

  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  const prisma = app.get(PrismaService);
  const audit = app.get(AuditService);
  try {
    const owner = await prisma.user.findFirst({ where: { roles: { some: { role: { key: 'SUPER_ADMIN' } } } }, orderBy: { createdAt: 'asc' } });
    if (!owner) throw new Error('Finish first-time setup in the ERP before importing');

    const products = await prisma.product.findMany({
      where: { code: { in: items.map((i) => i.code) } },
      select: {
        id: true,
        code: true,
        hasVariants: true,
        salePrice: true,
        minStock: true,
        variants: { select: { id: true, seq: true, avgCost: true, _count: { select: { movements: true } } } },
      },
    });
    const byCode = new Map(products.map((p) => [p.code, p]));
    const takenBarcodes = new Map(
      (await prisma.productBarcode.findMany({ where: { value: { in: [...barcodeFor.values(), ...items.map((i) => String(i.code))] } }, select: { value: true, variant: { select: { product: { select: { code: true } } } } } })).map(
        (b) => [b.value, b.variant.product.code],
      ),
    );

    const report = {
      file: basename(file),
      rows: all.length,
      skipped: [...skip],
      existing: 0,
      created: 0,
      withStock: 0,
      pieces: 0,
      value: D(0),
      priceChanged: [] as string[],
      negative: [] as string[],
      colours: [] as string[],
      alreadyMoved: [] as string[],
      barcodesAdded: 0,
      barcodeInUse: [] as string[],
    };
    for (const it of items) {
      const p = byCode.get(it.code);
      if (p) report.existing++;
      else report.created++;
      if (it.qty < 0) report.negative.push(`${it.code} ${it.name}: ${it.qty}`);
      if (p?.hasVariants) {
        report.colours.push(`${it.code} ${it.name}: ${it.qty} قطعة لكل الألوان`);
        continue;
      }
      const v = p?.variants.find((x) => x.seq === 0);
      if (v && v._count.movements > 0) {
        report.alreadyMoved.push(`${it.code} ${it.name}`);
        continue;
      }
      if (p && !p.salePrice.equals(D(it.price))) report.priceChanged.push(`${it.code} ${it.name}: ${p.salePrice.toFixed(2)} ← ${it.price}`);
      if (it.qty > 0) {
        report.withStock++;
        report.pieces += it.qty;
        report.value = report.value.plus(D(it.cost).times(it.qty));
      }
      const b = barcodeFor.get(it.code);
      if (b && takenBarcodes.has(b) && takenBarcodes.get(b) !== it.code) report.barcodeInUse.push(`${b}: مستخدم للصنف ${takenBarcodes.get(b)}، مطلوب للصنف ${it.code}`);
    }

    const runId = randomUUID();
    if (commit) {
      const location = await prisma.$transaction((tx: Tx) => defaultLocation(tx));
      let value = D(0);
      let withStock = 0;
      for (let i = 0; i < items.length; i += 100) {
        const batch = items.slice(i, i + 100);
        await prisma.$transaction(
          async (tx: Tx) => {
            const movements: MovementResult[] = [];
            for (const it of batch) {
              let p = byCode.get(it.code);
              if (p?.hasVariants) {
                await tx.product.update({ where: { id: p.id }, data: { minStock: it.min } });
                continue;
              }
              let v = p?.variants.find((x) => x.seq === 0);
              if (v && v._count.movements > 0) {
                // Stock, cost and price are left alone; a missing original barcode can still be added safely.
                const b = barcodeFor.get(it.code);
                if (b && !takenBarcodes.has(b)) {
                  await tx.productBarcode.create({ data: { variantId: v.id, value: b, kind: 'ORIGINAL' } });
                  takenBarcodes.set(b, it.code);
                  report.barcodesAdded++;
                }
                continue;
              }
              if (!p) {
                const created = await tx.product.create({
                  data: {
                    code: it.code,
                    nameAr: it.name || String(it.code),
                    salePrice: D(it.price.toFixed(2)),
                    minStock: it.min,
                    descriptionAr: it.notes,
                    publishOnWebsite: false,
                    internalNotes: `مستورد من السيستم القديم (${basename(file)})`,
                    createdById: owner.id,
                    variants: {
                      create: {
                        seq: 0,
                        isDefault: true,
                        avgCost: D(0),
                        barcodes: takenBarcodes.has(String(it.code)) ? undefined : { create: [{ value: String(it.code), kind: 'INTERNAL' }] },
                      },
                    },
                  },
                  select: { id: true, code: true, hasVariants: true, salePrice: true, minStock: true, variants: { select: { id: true, seq: true, avgCost: true, _count: { select: { movements: true } } } } },
                });
                p = created;
                v = created.variants[0]!;
                await tx.priceHistory.create({ data: { variantId: v.id, newPrice: D(it.price.toFixed(2)), newCost: D(it.cost.toFixed(4)), reason: 'استيراد من السيستم القديم', changedById: owner.id } });
              } else {
                const priceChanged = !p.salePrice.equals(D(it.price));
                await tx.product.update({ where: { id: p.id }, data: { minStock: it.min, ...(priceChanged ? { salePrice: D(it.price.toFixed(2)) } : {}) } });
                if (priceChanged || !v!.avgCost.equals(D(it.cost))) {
                  await tx.priceHistory.create({
                    data: { variantId: v!.id, oldPrice: p.salePrice, newPrice: D(it.price.toFixed(2)), oldCost: v!.avgCost, newCost: D(it.cost.toFixed(4)), reason: 'استيراد من السيستم القديم', changedById: owner.id },
                  });
                }
              }
              const b = barcodeFor.get(it.code);
              if (b && !takenBarcodes.has(b)) {
                await tx.productBarcode.create({ data: { variantId: v!.id, value: b, kind: 'ORIGINAL' } });
                takenBarcodes.set(b, it.code);
                report.barcodesAdded++;
              }
              if (it.qty > 0) {
                movements.push(
                  await applyMovement(tx, {
                    variantId: v!.id,
                    locationId: location.id,
                    type: 'OPENING',
                    quantity: it.qty,
                    unitCost: D(it.cost.toFixed(4)),
                    refType: 'OLD_SYSTEM_OPENING',
                    refId: runId,
                    reason: 'رصيد بداية من السيستم القديم',
                    userId: owner.id,
                  }),
                );
              } else {
                await tx.productVariant.update({ where: { id: v!.id }, data: { avgCost: D(it.cost.toFixed(4)) } });
              }
            }
            // Stock and its value land together, batch by batch: a run cut off half way leaves the books balanced, and
            // re-running continues with the items that have no movement yet.
            const batchValue = totalCostOf(movements);
            await postJournal(tx, {
              branchId: location.branchId,
              refType: 'OLD_SYSTEM_OPENING',
              refId: runId,
              memo: `رصيد بداية من السيستم القديم (${movements.length} صنف)`,
              createdById: owner.id,
              lines: [
                { account: ACCOUNTS.INVENTORY, debit: batchValue },
                { account: ACCOUNTS.OPENING_BALANCES, credit: batchValue },
              ],
            });
            value = value.plus(batchValue);
            withStock += movements.length;
          },
          { timeout: 120_000 },
        );
        console.log(`  ${Math.min(i + 100, items.length)} / ${items.length}`);
      }

      await prisma.$transaction(async (tx: Tx) => {
        // New products continue after the highest code in use.
        const max = await tx.product.aggregate({ _max: { code: true } });
        const next = Math.max(1000, (max._max.code ?? 999) + 1);
        await tx.$executeRaw`
          INSERT INTO document_sequences ("key", "prefix", "nextValue", "padding") VALUES ('PRODUCT', '', ${next}, 0)
          ON CONFLICT ("key") DO UPDATE SET "nextValue" = GREATEST(document_sequences."nextValue", ${next})`;
        await audit.record(tx, { userId: owner.id }, {
          action: 'product.import_old_system',
          entityType: 'Product',
          entityId: runId,
          after: { file: basename(file), items: items.length, created: report.created, withStock, value: value.toFixed(2), barcodesAdded: report.barcodesAdded },
        });
      });
      report.value = value;
    }

    const lines = [
      `${commit ? 'تم الاستيراد' : 'تقرير فقط (ما اتكتبش حاجة) — للاستيراد ضيفي --commit'}: ${report.file}`,
      `الأصناف في الملف: ${report.rows}، المتخطاة: ${report.skipped.join('، ') || 'لا شيء'}`,
      `موجودة في السيستم: ${report.existing}، جديدة: ${report.created}`,
      `برصيد: ${report.withStock} صنف، ${report.pieces} قطعة، قيمتها ${report.value.toFixed(2)} جنيه`,
      `باركود أصلي ${commit ? 'اتضاف' : 'هيتضاف'}: ${commit ? report.barcodesAdded : barcodeFor.size}`,
      '',
      `سطور فيها مشكلة (${problems.length}):`, ...problems,
      '',
      `سعر البيع اتغير لسعر السيستم القديم (${report.priceChanged.length}):`, ...report.priceChanged,
      '',
      `كمية بالسالب، دخلت صفر وتتعد في الجرد (${report.negative.length}):`, ...report.negative,
      '',
      `أصناف بألوان، من غير رصيد، تتعد لون لون (${report.colours.length}):`, ...report.colours,
      '',
      `باركود على أكتر من صنف ومحدش اتختار، ما اتضافش (${undecided.length}):`, ...undecided,
      '',
      `باركود شكله غلط، ما اتضافش (${badBarcodes.length}):`, ...badBarcodes,
      '',
      `باركود مستخدم لصنف تاني في السيستم، ما اتنقلش (${report.barcodeInUse.length}):`, ...report.barcodeInUse,
      '',
      `عليها حركة مخزن قبل كده، ما اتلمستش (${report.alreadyMoved.length}):`, ...report.alreadyMoved,
    ];
    const out = join(dirname(resolve(file)), `تقرير-الاستيراد${commit ? '' : '-تجربة'}.txt`);
    writeFileSync(out, '﻿' + lines.join('\r\n'));
    console.log(lines.slice(0, 5).join('\n'));
    console.log(`problems=${problems.length} priceChanged=${report.priceChanged.length} negative=${report.negative.length} colours=${report.colours.length} undecided=${undecided.length} badBarcodes=${badBarcodes.length} barcodeInUse=${report.barcodeInUse.length} alreadyMoved=${report.alreadyMoved.length}`);
    console.log(`Report: ${out}`);
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
