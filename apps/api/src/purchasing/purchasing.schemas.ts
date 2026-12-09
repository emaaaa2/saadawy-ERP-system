import { z } from 'zod';
import { money } from '../catalog/catalog.schemas';

const optionalText = (max = 500) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null));

const signedMoney = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^-?\d+(\.\d{1,2})?$/.test(v), 'رقم غير صحيح');

export const supplierSchema = z.object({
  name: z.string().trim().min(2, 'أدخل اسم المورد').max(150),
  companyName: optionalText(150),
  phone: optionalText(30),
  email: z
    .string()
    .trim()
    .email('بريد إلكتروني غير صحيح')
    .optional()
    .nullable()
    .or(z.literal('').transform(() => null)),
  address: optionalText(300),
  paymentTermsDays: z.number().int().min(0).max(365).optional().nullable(),
  notes: optionalText(1000),
  /** Only at creation: amount we already owe the supplier (negative = they owe us). */
  openingBalance: signedMoney.default('0'),
});

export const updateSupplierSchema = supplierSchema.omit({ openingBalance: true }).partial().extend({
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
});

export const paymentSchema = z.object({
  accountId: z.string().uuid(),
  amount: money.refine((v) => Number(v) > 0, 'المبلغ يجب أن يكون أكبر من صفر'),
  purchaseId: z.string().uuid().optional().nullable(),
  reference: optionalText(100),
  notes: optionalText(300),
});

export const refundSchema = z.object({
  accountId: z.string().uuid(),
  amount: money.refine((v) => Number(v) > 0, 'المبلغ يجب أن يكون أكبر من صفر'),
  reference: optionalText(100),
  notes: optionalText(300),
});

const itemSchema = z.object({
  variantId: z.string().uuid(),
  quantity: z.number().int().positive('الكمية يجب أن تكون أكبر من صفر').max(1_000_000),
  unitCost: money,
  discount: money.default('0'),
  batchNumber: optionalText(60),
  expiryDate: z.coerce.date().optional().nullable(),
  productionDate: z.coerce.date().optional().nullable(),
});

export const purchaseSchema = z.object({
  supplierId: z.string().uuid(),
  supplierInvoiceNo: optionalText(60),
  purchaseDate: z.coerce.date(),
  dueDate: z.coerce.date().optional().nullable(),
  invoiceDiscount: money.default('0'),
  extraCosts: money.default('0'),
  notes: optionalText(1000),
  items: z.array(itemSchema).min(1, 'أضف صنفًا واحدًا على الأقل').max(500),
});

export const updatePurchaseSchema = purchaseSchema.extend({ version: z.number().int().positive() });

export const receiveSchema = z.object({
  /** Omit to receive everything still outstanding. */
  lines: z
    .array(
      z.object({
        itemId: z.string().uuid(),
        quantity: z.number().int().positive().max(1_000_000),
        batchNumber: optionalText(60),
        expiryDate: z.coerce.date().optional().nullable(),
      }),
    )
    .optional(),
  notes: optionalText(300),
});

export const purchaseReturnSchema = z.object({
  lines: z.array(z.object({ itemId: z.string().uuid(), quantity: z.number().int().positive() })).min(1),
  reason: z.string().trim().min(3, 'اكتب سبب المرتجع').max(300),
});

export const listPurchasesSchema = z.object({
  q: z.string().trim().max(60).optional(),
  supplierId: z.string().uuid().optional(),
  status: z.enum(['DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CANCELLED']).optional(),
  due: z.enum(['OVERDUE', 'UNPAID']).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
});
