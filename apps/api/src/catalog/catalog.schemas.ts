import { z } from 'zod';

const decimalString = (max = 100_000_000) =>
  z
    .union([z.string(), z.number()])
    .transform((v) => String(v).trim())
    .refine((v) => /^\d+(\.\d{1,4})?$/.test(v), 'رقم غير صحيح')
    .refine((v) => Number(v) <= max, 'القيمة كبيرة جدًا');

export const money = decimalString();
export const percent = decimalString(100);
const profitPercent = decimalString(100000);

const optionalText = (max = 4000) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null));

const date = z.coerce.date();

export const barcodeValue = z
  .string()
  .trim()
  .min(3, 'الباركود قصير جدًا')
  .max(64)
  .regex(/^[\x21-\x7E]+$/, 'الباركود يجب أن يكون أرقامًا أو حروفًا إنجليزية بدون مسافات');

export const attributeSchema = z.object({
  type: z.enum(['COLOR', 'SHADE', 'FLAVOR', 'SIZE', 'OTHER']),
  valueAr: z.string().trim().min(1).max(60),
  valueEn: optionalText(60),
});

export const openingStockSchema = z.object({
  quantity: z.number().int().positive('الكمية يجب أن تكون أكبر من صفر').max(1_000_000),
  unitCost: money.optional(),
  batchNumber: z.string().trim().max(60).optional(),
  expiryDate: date.optional().nullable(),
  productionDate: date.optional().nullable(),
});

export const variantSchema = z.object({
  nameAr: optionalText(80),
  nameEn: optionalText(80),
  colorHex: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, 'لون غير صحيح')
    .optional()
    .nullable(),
  salePrice: money.optional().nullable(),
  attributes: z.array(attributeSchema).max(5).default([]),
  barcodes: z.array(barcodeValue).max(20).default([]),
  generateInternalBarcode: z.boolean().default(true),
  openingStock: z.array(openingStockSchema).max(50).default([]),
});

const productFields = {
  nameAr: z.string().trim().min(2, 'أدخل اسم الصنف').max(200),
  nameEn: optionalText(200),
  categoryId: z.string().uuid().optional().nullable(),
  subcategoryId: z.string().uuid().optional().nullable(),
  brandId: z.string().uuid().optional().nullable(),
  minStock: z.number().int().min(0).max(1_000_000).default(0),
  maxDiscountPercent: percent.default('0'),
  tracksExpiry: z.boolean().default(false),
  warrantyMonths: z.number().int().min(0).max(240).optional().nullable(),
  descriptionAr: optionalText(),
  descriptionEn: optionalText(),
  ingredientsAr: optionalText(),
  ingredientsEn: optionalText(),
  usageAr: optionalText(),
  usageEn: optionalText(),
  specsAr: optionalText(),
  specsEn: optionalText(),
  internalNotes: optionalText(),
  status: z.enum(['ACTIVE', 'INACTIVE']).default('ACTIVE'),
  publishOnWebsite: z.boolean().default(false),
};

/**
 * Pricing (R06): either a sale price or a profit % on the purchase cost; the other one is derived.
 * Selling Price = Purchase Cost × (1 + Profit% / 100).
 */
export const createProductSchema = z
  .object({
    ...productFields,
    purchaseCost: money.default('0'),
    salePrice: money.optional(),
    profitPercent: profitPercent.optional(),
    variants: z.array(variantSchema).min(1, 'أضف متغيرًا واحدًا على الأقل').max(99),
  })
  .refine((v) => v.salePrice !== undefined || v.profitPercent !== undefined, {
    message: 'أدخل سعر البيع أو نسبة الربح',
    path: ['salePrice'],
  });

export const updateProductSchema = z.object({
  version: z.number().int().positive(),
  ...Object.fromEntries(Object.entries(productFields).map(([k, v]) => [k, (v as z.ZodTypeAny).optional()])),
  salePrice: money.optional(),
  reason: optionalText(200),
}) as z.ZodType<
  Partial<{ [K in keyof typeof productFields]: z.infer<(typeof productFields)[K]> }> & {
    version: number;
    salePrice?: string;
    reason?: string | null;
  }
>;

export const updateVariantSchema = z.object({
  nameAr: optionalText(80),
  nameEn: optionalText(80),
  colorHex: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional()
    .nullable(),
  salePrice: money.optional().nullable(),
  attributes: z.array(attributeSchema).max(5).optional(),
  status: z.enum(['ACTIVE', 'INACTIVE', 'ARCHIVED']).optional(),
  reason: optionalText(200),
});

export const addBarcodeSchema = z.object({ value: barcodeValue, kind: z.enum(['ORIGINAL', 'EXTRA']).default('ORIGINAL') });

export const bulkUpdateSchema = z.object({
  productIds: z.array(z.string().uuid()).min(1).max(1000),
  set: z
    .object({
      categoryId: z.string().uuid().nullable().optional(),
      subcategoryId: z.string().uuid().nullable().optional(),
      brandId: z.string().uuid().nullable().optional(),
      status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
      publishOnWebsite: z.boolean().optional(),
      minStock: z.number().int().min(0).optional(),
    })
    .default({}),
  price: z
    .object({
      mode: z.enum(['SET', 'INCREASE_PERCENT', 'DECREASE_PERCENT', 'INCREASE_AMOUNT', 'DECREASE_AMOUNT']),
      value: money,
    })
    .optional(),
  reason: optionalText(200),
});

export const listProductsSchema = z.object({
  q: z.string().trim().max(100).optional(),
  categoryId: z.string().uuid().optional(),
  brandId: z.string().uuid().optional(),
  status: z.enum(['ACTIVE', 'INACTIVE', 'ARCHIVED', 'ALL']).default('ALL'),
  published: z.enum(['true', 'false']).optional(),
  stock: z.enum(['OUT', 'LOW', 'OK']).optional(),
  expiry: z.enum(['EXPIRED', 'SOON', 'OK']).optional(),
  attribute: z.string().trim().max(60).optional(),
  // Quick filters for tidying the catalogue: no original barcode, no purchase cost (needs products.view_cost), no photo, with colours.
  flag: z.enum(['NO_BARCODE', 'NO_COST', 'NO_IMAGE', 'VARIANTS']).optional(),
  sort: z.enum(['code', '-code', 'name', 'stock', '-stock', 'price', '-price', '-updated']).default('-code'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
});

export const taxonomySchema = z.object({
  nameAr: z.string().trim().min(1, 'أدخل الاسم').max(100),
  nameEn: optionalText(100),
  parentId: z.string().uuid().optional().nullable(),
});

export const adjustmentSchema = z
  .object({
    locationId: z.string().uuid().optional(),
    type: z.enum(['DAMAGE', 'LOSS', 'EXPIRED', 'ADJUSTMENT']),
    reason: z.string().trim().min(3, 'اكتب سبب التسوية').max(300),
    lines: z
      .array(
        z.object({
          variantId: z.string().uuid(),
          quantity: z.number().int().refine((n) => n !== 0, 'الكمية لا يمكن أن تكون صفرًا'),
          batchId: z.string().uuid().optional(),
          batch: z
            .object({ batchNumber: z.string().trim().min(1).max(60), expiryDate: date.optional().nullable() })
            .optional(),
          unitCost: money.optional(),
        }),
      )
      .min(1)
      .max(500),
  })
  .refine((v) => v.type === 'ADJUSTMENT' || v.lines.every((l) => l.quantity > 0), {
    message: 'في التالف والفاقد والمنتهي تُكتب الكمية الخارجة كرقم موجب',
    path: ['lines'],
  });
