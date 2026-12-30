import { z } from 'zod';

/**
 * What the receipt prints and in which order (Settings → Printing). Each list holds every known part exactly once;
 * a saved list is repaired on reading: unknown or repeated parts are dropped and parts added in a later version
 * appear at the end. A part marked `locked` makes the paper an invoice, so it can move but not be hidden.
 */
type Part = { key: string; show: boolean; locked?: true };
const PARTS = {
  blocks: [
    { key: 'header', show: true },
    { key: 'details', show: true, locked: true },
    { key: 'items', show: true, locked: true },
    { key: 'summary', show: true },
    { key: 'due', show: true, locked: true },
    { key: 'paid', show: true },
    { key: 'payments', show: true },
    { key: 'policy', show: true },
    { key: 'footer', show: true },
    { key: 'website', show: true },
    { key: 'qr', show: true },
  ],
  header: [
    { key: 'logo', show: true },
    { key: 'name', show: true },
    { key: 'address', show: true },
    { key: 'phone', show: true },
    { key: 'taxNumber', show: true },
    { key: 'commercialRegister', show: false },
    { key: 'text', show: true },
  ],
  details: [
    { key: 'date', show: true },
    { key: 'customer', show: true },
    { key: 'mobile', show: true },
    { key: 'cashier', show: true },
    { key: 'salesperson', show: true },
    { key: 'device', show: false },
    { key: 'notes', show: true },
  ],
  columns: [
    { key: 'code', show: false },
    { key: 'item', show: true, locked: true },
    { key: 'price', show: true },
    { key: 'discount', show: true },
    { key: 'after', show: true },
    { key: 'qty', show: true, locked: true },
    { key: 'total', show: true, locked: true },
  ],
  summary: [
    { key: 'subtotal', show: true },
    { key: 'discount', show: true },
    { key: 'itemsCount', show: true },
    { key: 'piecesCount', show: true },
  ],
} satisfies Record<string, Part[]>;

type Fields = Record<keyof typeof PARTS, { key: string; show: boolean }[]>;
const partList = (parts: Part[]) =>
  z
    .array(z.object({ key: z.string().max(40), show: z.boolean() }))
    .max(50)
    .default([])
    .transform((saved) => {
      const known = new Map(parts.map((p) => [p.key, p]));
      const out = new Map<string, boolean>();
      for (const s of saved) if (known.has(s.key) && !out.has(s.key)) out.set(s.key, s.show);
      for (const p of parts) if (!out.has(p.key)) out.set(p.key, p.show);
      return [...out].map(([key, show]) => ({ key, show: show || !!known.get(key)!.locked }));
    });

const fields = z.object({
  blocks: partList(PARTS.blocks),
  header: partList(PARTS.header),
  details: partList(PARTS.details),
  columns: partList(PARTS.columns),
  summary: partList(PARTS.summary),
});

/** Settings saved before the layout existed only had two switches: logo and cashier name. */
const upgrade = (v: unknown) => {
  if (!v || typeof v !== 'object' || 'fields' in v) return v;
  const old = v as { showLogo?: boolean; showCashier?: boolean };
  const hide = (list: Part[], key: string, show?: boolean) => list.map((p) => ({ key: p.key, show: p.key === key ? show !== false : p.show }));
  return { ...v, fields: { header: hide(PARTS.header, 'logo', old.showLogo), details: hide(PARTS.details, 'cashier', old.showCashier) } };
};

export const receiptSchema = z.preprocess(
  upgrade,
  z.object({
    paper: z.enum(['80', '58', 'A4']).default('80'),
    /** Printed width on the 80 mm roll (owner, 2026-12-23: 7.7 cm). */
    widthMm: z.number().min(70, 'العرض من 7 لـ 8 سم').max(80, 'العرض من 7 لـ 8 سم').default(77),
    header: z.string().max(300).default(''),
    footer: z.string().max(300).default('شكرًا لزيارتكم'),
    returnPolicy: z.string().max(300).default(''),
    /** QR code printed on the receipt (see qr.service); null = none. */
    qrLinkId: z.string().uuid().nullable().default(null),
    qrCaption: z.string().max(100).default(''),
    fields,
  }),
);
export const receiptDefaults = () => receiptSchema.parse({});
export const lockedReceiptParts = Object.fromEntries(Object.entries(PARTS).map(([k, list]) => [k, (list as Part[]).filter((p) => p.locked).map((p) => p.key)])) as Record<keyof Fields, string[]>;
