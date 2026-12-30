import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { money as toMoney } from '@saadawy/shared';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { AuditContext, AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { AppError } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { createProductSchema } from './catalog.schemas';
import { ProductsService } from './products.service';

/** Column definitions: key, Arabic header, English header. Either header language is accepted on import. */
export const COLUMNS = [
  { key: 'productRef', ar: 'مجموعة الصنف', en: 'Product group' },
  { key: 'code', ar: 'كود الصنف', en: 'Code' },
  { key: 'nameAr', ar: 'اسم الصنف عربي', en: 'Name (Arabic)' },
  { key: 'nameEn', ar: 'اسم الصنف إنجليزي', en: 'Name (English)' },
  { key: 'category', ar: 'النوع', en: 'Category' },
  { key: 'subcategory', ar: 'النوع الفرعي', en: 'Subcategory' },
  { key: 'brand', ar: 'البراند', en: 'Brand' },
  { key: 'purchaseCost', ar: 'سعر الشراء', en: 'Purchase cost' },
  { key: 'salePrice', ar: 'سعر البيع', en: 'Sale price' },
  { key: 'profitPercent', ar: 'نسبة الربح', en: 'Profit %' },
  { key: 'minStock', ar: 'الحد الأدنى', en: 'Min stock' },
  { key: 'maxDiscountPercent', ar: 'أقصى خصم %', en: 'Max discount %' },
  { key: 'tracksExpiry', ar: 'له صلاحية', en: 'Tracks expiry' },
  { key: 'variantName', ar: 'اسم المتغير', en: 'Variant name' },
  { key: 'color', ar: 'اللون', en: 'Color' },
  { key: 'shade', ar: 'الدرجة', en: 'Shade' },
  { key: 'flavor', ar: 'النكهة', en: 'Flavor' },
  { key: 'size', ar: 'المقاس', en: 'Size' },
  { key: 'variantPrice', ar: 'سعر المتغير', en: 'Variant price' },
  { key: 'barcodes', ar: 'الباركود', en: 'Barcodes' },
  { key: 'openingQty', ar: 'رصيد البداية', en: 'Opening qty' },
  { key: 'batchNumber', ar: 'رقم التشغيلة', en: 'Batch' },
  { key: 'expiryDate', ar: 'تاريخ الصلاحية', en: 'Expiry date' },
  { key: 'descriptionAr', ar: 'الوصف عربي', en: 'Description (Arabic)' },
  { key: 'publishOnWebsite', ar: 'منشور على الموقع', en: 'Published' },
  { key: 'onHand', ar: 'الرصيد', en: 'On hand' },
  { key: 'status', ar: 'الحالة', en: 'Status' },
] as const;

type Key = (typeof COLUMNS)[number]['key'];
type Row = Partial<Record<Key, string>> & { __row: number };

export interface ImportIssue {
  row: number;
  field?: string;
  message: string;
}

const YES = new Set(['نعم', 'yes', 'y', 'true', '1', 'صح']);
/** Above the whole catalogue (about 4,900 rows), so an exported file can always be imported again. */
const MAX_ROWS = 20_000;

function cellText(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') {
    if ('result' in v && v.result !== undefined) return cellText(v.result as ExcelJS.CellValue);
    if ('text' in v) return String(v.text);
    if ('richText' in v) return v.richText.map((r) => r.text).join('');
    return '';
  }
  return String(v).trim();
}

/** Spreadsheet formula injection guard for exported text cells. */
function safeText(v: string) {
  return /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
}

/** Takes off the ' that safeText put in front. */
const unsafeText = (v: string) => (/^'[=+\-@]/.test(v) ? v.slice(1) : v);

interface ProductUpdate {
  id: string;
  code: number;
  version: number;
  before: { nameAr: string; nameEn: string | null; salePrice: string; minStock: number };
  data: { nameAr?: string; nameEn?: string; salePrice?: string; minStock?: number };
}

@Injectable()
export class ImportExportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly products: ProductsService,
    private readonly audit: AuditService,
  ) {}

  private async readRows(file: { buffer: Buffer; originalname: string }): Promise<Row[]> {
    const wb = new ExcelJS.Workbook();
    const isCsv = /\.csv$/i.test(file.originalname);
    try {
      if (isCsv) {
        const { Readable } = await import('node:stream');
        const text = file.buffer.toString('utf8').replace(/^﻿/, '');
        // Cells stay text: guessing would drop the leading zeros of barcodes and turn some names into dates.
        await wb.csv.read(Readable.from([text]), { map: (v: unknown) => v });
      } else {
        await wb.xlsx.load(file.buffer as unknown as ArrayBuffer);
      }
    } catch {
      throw new AppError('INVALID_FILE', 'تعذر قراءة الملف، استخدم Excel (xlsx) أو CSV', HttpStatus.UNPROCESSABLE_ENTITY);
    }
    const ws = wb.worksheets[0];
    if (!ws) throw new AppError('INVALID_FILE', 'الملف فارغ', HttpStatus.UNPROCESSABLE_ENTITY);
    const headerMap = new Map<number, Key>();
    ws.getRow(1).eachCell((cell, col) => {
      const h = cellText(cell.value).toLowerCase();
      const c = COLUMNS.find((c) => c.ar.toLowerCase() === h || c.en.toLowerCase() === h || c.key.toLowerCase() === h);
      if (c) headerMap.set(col, c.key);
    });
    if (![...headerMap.values()].some((k) => k === 'nameAr' || k === 'code')) {
      throw new AppError('INVALID_FILE', 'لم يتم العثور على عمود "اسم الصنف عربي" في الصف الأول', HttpStatus.UNPROCESSABLE_ENTITY);
    }
    const rows: Row[] = [];
    ws.eachRow((row, n) => {
      if (n === 1) return;
      const r: Row = { __row: n };
      headerMap.forEach((key, col) => {
        const t = unsafeText(cellText(row.getCell(col).value));
        if (t) r[key] = t;
      });
      if (Object.keys(r).length > 1) rows.push(r);
    });
    if (rows.length > MAX_ROWS) throw new AppError('TOO_MANY_ROWS', `الحد الأقصى ${MAX_ROWS} صف في الملف الواحد`, HttpStatus.UNPROCESSABLE_ENTITY);
    return rows;
  }

  /**
   * Validates the whole file and builds the product payloads. Nothing is written.
   * Rows sharing the same "product group" become variants of one product.
   * Rows with a product code (an exported file) update that product: see buildUpdates.
   */
  private async build(rows: Row[]) {
    const issues: ImportIssue[] = [];
    const [categories, brands] = await Promise.all([
      this.prisma.category.findMany({ where: { status: { not: 'ARCHIVED' } } }),
      this.prisma.brand.findMany({ where: { status: { not: 'ARCHIVED' } } }),
    ]);
    const newCategories = new Set<string>();
    const newSubcategories = new Set<string>();
    const newBrands = new Set<string>();

    const coded = rows.filter((r) => r.code);
    const { updates, ignored } = await this.buildUpdates(coded, issues);
    const groups = new Map<string, Row[]>();
    for (const r of rows) {
      if (r.code) continue;
      const key = r.productRef ? `ref:${r.productRef}` : `row:${r.__row}`;
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }

    const barcodeRows = new Map<string, number>();
    const payloads: { rows: number[]; categoryName?: string; subcategoryName?: string; brandName?: string; input: unknown }[] = [];
    for (const groupRows of groups.values()) {
      const head = groupRows[0]!;
      const num = (v: string | undefined, field: string, row: number) => {
        if (v === undefined || v === '') return undefined;
        const n = v.replace(/,/g, '').replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
        if (!/^\d+(\.\d+)?$/.test(n)) {
          issues.push({ row, field, message: 'رقم غير صحيح' });
          return undefined;
        }
        return n;
      };
      if (!head.nameAr) issues.push({ row: head.__row, field: 'nameAr', message: 'اسم الصنف مطلوب' });
      if (!head.purchaseCost) issues.push({ row: head.__row, field: 'purchaseCost', message: 'سعر الشراء مطلوب' });
      if (!head.salePrice && !head.profitPercent) issues.push({ row: head.__row, field: 'salePrice', message: 'أدخل سعر البيع أو نسبة الربح' });

      const cat = head.category ? categories.find((c) => !c.parentId && c.nameAr === head.category) : undefined;
      if (head.category && !cat) newCategories.add(head.category);
      if (head.subcategory) {
        const parentKnown = cat && categories.some((c) => c.parentId === cat.id && c.nameAr === head.subcategory);
        if (!parentKnown) newSubcategories.add(`${head.category ?? ''} › ${head.subcategory}`);
        if (!head.category) issues.push({ row: head.__row, field: 'subcategory', message: 'النوع الفرعي يحتاج نوعًا رئيسيًا' });
      }
      if (head.brand && !brands.some((b) => b.nameAr === head.brand)) newBrands.add(head.brand);

      const tracksExpiry = YES.has((head.tracksExpiry ?? '').toLowerCase());
      const isVariantGroup = groupRows.length > 1 || groupRows.some((r) => r.color || r.shade || r.flavor || r.size);
      const variants = groupRows.map((r) => {
        const barcodes = (r.barcodes ?? '')
          .split(/[|,;\n]/)
          .map((b) => b.trim())
          .filter(Boolean);
        for (const b of barcodes) {
          if (barcodeRows.has(b)) issues.push({ row: r.__row, field: 'barcodes', message: `الباركود ${b} مكرر في الصف ${barcodeRows.get(b)}` });
          else barcodeRows.set(b, r.__row);
        }
        const qty = num(r.openingQty, 'openingQty', r.__row);
        if (qty && !/^\d+$/.test(qty)) issues.push({ row: r.__row, field: 'openingQty', message: 'الرصيد يجب أن يكون عددًا صحيحًا' });
        if (qty && Number(qty) > 0 && tracksExpiry && (!r.batchNumber || !r.expiryDate)) {
          issues.push({ row: r.__row, field: 'expiryDate', message: 'الصنف له صلاحية: رقم التشغيلة وتاريخ الصلاحية مطلوبان' });
        }
        const attributes = (
          [
            ['COLOR', r.color],
            ['SHADE', r.shade],
            ['FLAVOR', r.flavor],
            ['SIZE', r.size],
          ] as const
        )
          .filter(([, v]) => !!v)
          .map(([type, valueAr]) => ({ type, valueAr: valueAr! }));
        if (isVariantGroup && attributes.length === 0 && !r.variantName) {
          issues.push({ row: r.__row, field: 'variantName', message: 'صفوف نفس المجموعة تحتاج اسم متغير أو لون/درجة/نكهة/مقاس' });
        }
        return {
          nameAr: r.variantName ?? null,
          attributes,
          salePrice: num(r.variantPrice, 'variantPrice', r.__row) ?? null,
          barcodes,
          generateInternalBarcode: true,
          openingStock:
            qty && Number(qty) > 0
              ? [{ quantity: Number(qty), batchNumber: r.batchNumber, expiryDate: r.expiryDate ? new Date(r.expiryDate) : null }]
              : [],
        };
      });
      payloads.push({
        rows: groupRows.map((r) => r.__row),
        categoryName: head.category,
        subcategoryName: head.subcategory,
        brandName: head.brand,
        input: {
          nameAr: head.nameAr ?? '',
          nameEn: head.nameEn ?? null,
          purchaseCost: num(head.purchaseCost, 'purchaseCost', head.__row) ?? '0',
          salePrice: num(head.salePrice, 'salePrice', head.__row),
          profitPercent: num(head.profitPercent, 'profitPercent', head.__row),
          minStock: Number(num(head.minStock, 'minStock', head.__row) ?? 0),
          maxDiscountPercent: num(head.maxDiscountPercent, 'maxDiscountPercent', head.__row) ?? '0',
          tracksExpiry,
          descriptionAr: head.descriptionAr ?? null,
          publishOnWebsite: YES.has((head.publishOnWebsite ?? '').toLowerCase()),
          variants,
        },
      });
    }

    // Schema validation of each payload (same rules as the product form).
    for (const p of payloads) {
      const res = createProductSchema.safeParse(p.input);
      if (!res.success) {
        for (const i of res.error.issues) issues.push({ row: p.rows[0]!, field: i.path.join('.'), message: i.message });
      }
    }
    // Barcodes already in the database.
    const existing = await this.prisma.productBarcode.findMany({ where: { value: { in: [...barcodeRows.keys()] } }, select: { value: true } });
    for (const e of existing) issues.push({ row: barcodeRows.get(e.value)!, field: 'barcodes', message: `الباركود ${e.value} مسجل لصنف موجود` });

    issues.sort((a, b) => a.row - b.row);
    return {
      payloads,
      updates,
      issues,
      summary: {
        updated: updates.length,
        ignored,
        rows: rows.length,
        products: payloads.length,
        variants: payloads.reduce((a, p) => a + (p.input as { variants: unknown[] }).variants.length, 0),
        newCategories: [...newCategories],
        newSubcategories: [...newSubcategories],
        newBrands: [...newBrands],
      },
    };
  }

  /**
   * Rows of products that already exist: names, sale price and minimum stock follow the file; an empty cell or a missing
   * column changes nothing. Stock, cost and colour prices are never taken from a file (they need a count, a purchase or
   * the product page), so different values there are only counted in `ignored`.
   */
  private async buildUpdates(rows: Row[], issues: ImportIssue[]) {
    const updates: ProductUpdate[] = [];
    let ignored = 0;
    if (!rows.length) return { updates, ignored };
    const digits = (v: string) => v.replace(/,/g, '').replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
    const byCode = new Map<number, Row[]>();
    for (const r of rows) {
      const code = Number(digits(r.code!));
      if (!Number.isInteger(code) || code <= 0 || code > 2_147_483_647) issues.push({ row: r.__row, field: 'code', message: 'كود الصنف غير صحيح' });
      else byCode.set(code, [...(byCode.get(code) ?? []), r]);
    }
    const products = await this.prisma.product.findMany({
      where: { code: { in: [...byCode.keys()] } },
      include: { variants: { orderBy: { seq: 'asc' } } },
    });
    const known = new Map(products.map((p) => [p.code, p]));
    const stock = await this.products.stockByVariant(this.prisma, products.flatMap((p) => p.variants.map((v) => v.id)));
    for (const [code, group] of byCode) {
      const p = known.get(code);
      if (!p) {
        issues.push({ row: group[0]!.__row, field: 'code', message: `لا يوجد صنف بالكود ${code}؛ اترك الكود فارغًا لإضافة صنف جديد` });
        continue;
      }
      if (group.length > Math.max(1, p.variants.length)) {
        issues.push({ row: group.at(-1)!.__row, field: 'code', message: `كود الصنف ${code} مكرر في الملف` });
        continue;
      }
      // Colours repeat the product's own values on every row, so one edited row is enough; two different edits are not.
      const changed = (key: 'nameAr' | 'nameEn' | 'salePrice' | 'minStock', current: string, read: (v: string, r: Row) => string | undefined) => {
        let next: string | undefined;
        for (const r of group) {
          if (r[key] === undefined) continue;
          const v = read(r[key]!, r);
          if (v === undefined || v === current) continue;
          if (next !== undefined && next !== v) issues.push({ row: r.__row, field: key, message: 'قيم مختلفة لنفس الصنف في أكثر من صف' });
          next = v;
        }
        return next;
      };
      const name = (max: number, field: string) => (v: string, r: Row) => {
        if (v.length <= max) return v;
        issues.push({ row: r.__row, field, message: `الحد الأقصى ${max} حرف` });
        return undefined;
      };
      const nameAr = changed('nameAr', p.nameAr.trim(), name(200, 'nameAr'));
      const nameEn = changed('nameEn', (p.nameEn ?? '').trim(), name(200, 'nameEn'));
      const salePrice = changed('salePrice', p.salePrice.toFixed(2), (v, r) => {
        const n = digits(v);
        if (/^\d{1,10}(\.\d+)?$/.test(n)) return toMoney(n).toFixed(2);
        issues.push({ row: r.__row, field: 'salePrice', message: 'رقم غير صحيح' });
        return undefined;
      });
      const minStock = changed('minStock', String(p.minStock), (v, r) => {
        const n = digits(v);
        if (/^\d{1,6}$/.test(n)) return String(Number(n));
        issues.push({ row: r.__row, field: 'minStock', message: 'رقم غير صحيح' });
        return undefined;
      });
      group.forEach((r, i) => {
        const v = p.variants[i];
        const differs = (cell: string | undefined, now: number) => cell !== undefined && Number(digits(cell)) !== now;
        if (v && (differs(r.onHand, stock.get(v.id)?.onHand ?? 0) || differs(r.purchaseCost, Number(v.avgCost.toFixed(2))) || differs(r.variantPrice, v.salePrice ? Number(v.salePrice.toFixed(2)) : NaN))) ignored++;
      });
      if (nameAr === undefined && nameEn === undefined && salePrice === undefined && minStock === undefined) continue;
      updates.push({
        id: p.id,
        code,
        version: p.version,
        before: { nameAr: p.nameAr, nameEn: p.nameEn, salePrice: p.salePrice.toFixed(2), minStock: p.minStock },
        data: { nameAr, nameEn, salePrice, minStock: minStock === undefined ? undefined : Number(minStock) },
      });
    }
    return { updates, ignored };
  }

  private async applyUpdate(tx: Prisma.TransactionClient, user: AuthUser, ctx: AuditContext, u: ProductUpdate) {
    const { salePrice, ...fields } = u.data;
    const price = salePrice === undefined ? undefined : new Prisma.Decimal(salePrice);
    const res = await tx.product.updateMany({ where: { id: u.id, version: u.version }, data: { ...fields, salePrice: price, version: { increment: 1 } } });
    if (res.count !== 1) throw new AppError('VERSION_MISMATCH', `تم تعديل الصنف ${u.code} من مستخدم آخر، أعد المعاينة`, HttpStatus.CONFLICT);
    if (price) {
      const variants = await tx.productVariant.findMany({ where: { productId: u.id, salePrice: null }, select: { id: true } });
      await tx.priceHistory.createMany({
        data: variants.map((v) => ({ variantId: v.id, oldPrice: new Prisma.Decimal(u.before.salePrice), newPrice: price, reason: 'استيراد من ملف', changedById: user.id })),
      });
    }
    await this.audit.record(tx, ctx, {
      action: price ? 'product.price_change' : 'product.update',
      entityType: 'Product',
      entityId: u.id,
      before: u.before,
      after: u.data,
      reason: 'استيراد من ملف',
    });
  }

  async preview(file: { buffer: Buffer; originalname: string }) {
    const rows = await this.readRows(file);
    const { issues, summary, payloads } = await this.build(rows);
    return {
      valid: issues.length === 0,
      issues: issues.slice(0, 500),
      issueCount: issues.length,
      summary,
      sample: payloads.slice(0, 50).map((p) => ({ rows: p.rows, ...(p.input as object), category: p.categoryName, brand: p.brandName })),
    };
  }

  /** All-or-nothing: either every row of the file is applied, or none is. */
  async commit(user: AuthUser, ctx: AuditContext, file: { buffer: Buffer; originalname: string }) {
    const rows = await this.readRows(file);
    const { payloads, updates, issues, summary } = await this.build(rows);
    if (updates.some((u) => u.data.salePrice !== undefined) && !user.permissions.has('products.change_price')) {
      throw new AppError('FORBIDDEN', 'ليس لديك صلاحية تغيير الأسعار', HttpStatus.FORBIDDEN);
    }
    if (issues.length) {
      throw new AppError('IMPORT_INVALID', `الملف به ${issues.length} خطأ، راجع المعاينة`, HttpStatus.UNPROCESSABLE_ENTITY, { issues: issues.slice(0, 500) });
    }
    const created = await this.prisma.$transaction(
      async (tx) => {
        const catId = new Map<string, string>();
        const brandId = new Map<string, string>();
        const ids: string[] = [];
        for (const u of updates) await this.applyUpdate(tx, user, ctx, u);
        for (const p of payloads) {
          const input = createProductSchema.parse(p.input);
          if (p.categoryName) {
            if (!catId.has(p.categoryName)) {
              const c =
                (await tx.category.findFirst({ where: { parentId: null, nameAr: p.categoryName } })) ??
                (await tx.category.create({ data: { nameAr: p.categoryName } }));
              catId.set(p.categoryName, c.id);
            }
            input.categoryId = catId.get(p.categoryName)!;
            if (p.subcategoryName) {
              const key = `${p.categoryName}›${p.subcategoryName}`;
              if (!catId.has(key)) {
                const s =
                  (await tx.category.findFirst({ where: { parentId: input.categoryId, nameAr: p.subcategoryName } })) ??
                  (await tx.category.create({ data: { nameAr: p.subcategoryName, parentId: input.categoryId } }));
                catId.set(key, s.id);
              }
              input.subcategoryId = catId.get(key)!;
            }
          }
          if (p.brandName) {
            if (!brandId.has(p.brandName)) {
              const b = (await tx.brand.findUnique({ where: { nameAr: p.brandName } })) ?? (await tx.brand.create({ data: { nameAr: p.brandName } }));
              brandId.set(p.brandName, b.id);
            }
            input.brandId = brandId.get(p.brandName)!;
          }
          ids.push(await this.products.createInTx(tx, user, ctx, input));
        }
        await this.audit.record(tx, ctx, { action: 'product.import', entityType: 'Product', after: { file: file.originalname, ...summary } });
        return ids;
      },
      { timeout: 600_000, maxWait: 20_000 },
    );
    return { created: created.length, updated: updates.length, summary };
  }

  /** Export (R08). Cost columns only for users with products.view_cost. */
  async export(user: AuthUser, format: 'xlsx' | 'csv'): Promise<Buffer> {
    const showCost = user.permissions.has('products.view_cost');
    const products = await this.prisma.product.findMany({
      where: { status: { not: 'ARCHIVED' } },
      orderBy: { code: 'asc' },
      include: {
        category: true,
        subcategory: true,
        brand: true,
        variants: { orderBy: { seq: 'asc' }, include: { attributes: true, barcodes: true } },
      },
    });
    const stock = await this.products.stockByVariant(this.prisma, products.flatMap((p) => p.variants.map((v) => v.id)));
    const cols = COLUMNS.filter((c) => showCost || (c.key !== 'purchaseCost' && c.key !== 'profitPercent'));
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Saadawy Store ERP';
    const ws = wb.addWorksheet('Products', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 1 }] });
    ws.columns = cols.map((c) => ({ header: c.ar, key: c.key, width: Math.max(12, c.ar.length + 4) }));
    ws.getRow(1).font = { bold: true };
    for (const p of products) {
      for (const v of p.variants) {
        const attr = (t: string) => v.attributes.find((a) => a.type === t)?.valueAr ?? '';
        const row: Record<string, string | number> = {
          productRef: p.hasVariants ? String(p.code) : '',
          code: p.code,
          nameAr: safeText(p.nameAr),
          nameEn: safeText(p.nameEn ?? ''),
          category: safeText(p.category?.nameAr ?? ''),
          subcategory: safeText(p.subcategory?.nameAr ?? ''),
          brand: safeText(p.brand?.nameAr ?? ''),
          purchaseCost: Number(v.avgCost.toFixed(2)),
          salePrice: Number(p.salePrice.toFixed(2)),
          profitPercent: p.profitPercent ? Number(p.profitPercent.toFixed(2)) : '',
          minStock: p.minStock,
          maxDiscountPercent: Number(p.maxDiscountPercent.toFixed(2)),
          tracksExpiry: p.tracksExpiry ? 'نعم' : 'لا',
          variantName: safeText(v.nameAr ?? ''),
          color: safeText(attr('COLOR')),
          shade: safeText(attr('SHADE')),
          flavor: safeText(attr('FLAVOR')),
          size: safeText(attr('SIZE')),
          variantPrice: v.salePrice ? Number(v.salePrice.toFixed(2)) : '',
          barcodes: v.barcodes.map((b) => b.value).join(' | '),
          descriptionAr: safeText(p.descriptionAr ?? ''),
          publishOnWebsite: p.publishOnWebsite ? 'نعم' : 'لا',
          onHand: stock.get(v.id)?.onHand ?? 0,
          status: p.status,
        };
        ws.addRow(row);
      }
    }
    // Barcodes as text so Excel never turns them into 1.23E+12.
    const bcCol = cols.findIndex((c) => c.key === 'barcodes') + 1;
    if (bcCol > 0) ws.getColumn(bcCol).numFmt = '@';
    if (format === 'csv') {
      const buf = await wb.csv.writeBuffer();
      return Buffer.concat([Buffer.from('﻿', 'utf8'), Buffer.from(buf as ArrayBuffer)]);
    }
    return Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer);
  }

  /** Empty template with the import columns (and an example row the user deletes). */
  async template(): Promise<Buffer> {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Import', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 1 }] });
    const cols = COLUMNS.filter((c) => !['code', 'onHand', 'status'].includes(c.key));
    ws.columns = cols.map((c) => ({ header: c.ar, key: c.key, width: Math.max(12, c.ar.length + 4) }));
    ws.getRow(1).font = { bold: true };
    const bcCol = cols.findIndex((c) => c.key === 'barcodes') + 1;
    ws.getColumn(bcCol).numFmt = '@';
    const note = wb.addWorksheet('تعليمات');
    note.addRows([
      ['• كل صف = صنف، إلا إذا تكرر نفس "مجموعة الصنف" في أكثر من صف فتصبح متغيرات (ألوان/درجات/نكهات) لنفس الصنف.'],
      ['• كود الصنف يُولد تلقائيًا بداية من 1000، ولا تكتبه للأصناف الجديدة.'],
      ['• ملف التصدير ممكن يتعدل ويترفع تاني: الصفوف اللي فيها كود بتحدّث الاسم وسعر البيع والحد الأدنى فقط، والرصيد وسعر الشراء لا يتغيران من الملف.'],
      ['• أكثر من باركود في نفس الخانة: افصل بينها بعلامة |'],
      ['• "له صلاحية": نعم / لا. لو نعم ومعه رصيد بداية فرقم التشغيلة وتاريخ الصلاحية (YYYY-MM-DD) مطلوبان.'],
      ['• اكتب سعر البيع أو نسبة الربح (يُحسب الآخر تلقائيًا).'],
      ['• الأنواع والبراندات غير الموجودة تُنشأ تلقائيًا (تظهر في المعاينة قبل الاعتماد).'],
      ['• الاستيراد يتم بالكامل أو لا يتم: أي خطأ في أي صف يوقف العملية حتى تصلحه.'],
    ]);
    note.getColumn(1).width = 120;
    return Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer);
  }
}

export const importFileSchema = z.object({ originalname: z.string().regex(/\.(xlsx|csv)$/i, 'الملف يجب أن يكون xlsx أو csv') });
