export interface Named {
  id: string;
  nameAr: string;
  nameEn: string | null;
}

export interface Variant {
  id: string;
  seq: number;
  isDefault: boolean;
  nameAr: string | null;
  nameEn: string | null;
  colorHex: string | null;
  imagePath: string | null;
  status: 'ACTIVE' | 'INACTIVE' | 'ARCHIVED';
  salePrice: string;
  priceOverride: boolean;
  attributes: { type: AttributeType; valueAr: string; valueEn: string | null }[];
  barcodes: { id: string; value: string; kind: 'INTERNAL' | 'ORIGINAL' | 'EXTRA' }[];
  onHand: number;
  reserved: number;
  available: number;
  avgCost?: string;
  profitPercent?: string | null;
}

export type AttributeType = 'COLOR' | 'SHADE' | 'FLAVOR' | 'SIZE' | 'OTHER';

export interface Product {
  id: string;
  code: number;
  nameAr: string;
  nameEn: string | null;
  category: Named | null;
  subcategory: Named | null;
  brand: Named | null;
  hasVariants: boolean;
  salePrice: string;
  minStock: number;
  maxDiscountPercent: string;
  tracksExpiry: boolean;
  warrantyMonths: number | null;
  descriptionAr: string | null;
  descriptionEn: string | null;
  ingredientsAr: string | null;
  ingredientsEn: string | null;
  usageAr: string | null;
  usageEn: string | null;
  specsAr: string | null;
  specsEn: string | null;
  internalNotes: string | null;
  status: 'ACTIVE' | 'INACTIVE' | 'ARCHIVED';
  publishOnWebsite: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
  images: { id: string; path: string; isPrimary: boolean }[];
  variants: Variant[];
  onHand: number;
  reserved: number;
  available: number;
  batches?: { batchId: string; variantId: string; batchNumber: string; expiryDate: string | null; productionDate: string | null; onHand: number }[];
  stockState?: 'OUT' | 'LOW' | 'OK';
  nearestExpiry?: string | null;
  expiryState?: 'EXPIRED' | 'SOON' | 'OK' | null;
}

export interface Page<T> {
  total: number;
  page: number;
  pageSize: number;
  items: T[];
}

export interface CategoryNode extends Named {
  productCount: number;
  children: (Named & { productCount: number })[];
}

export interface Brand extends Named {
  productCount: number;
}

export interface LabelSettings {
  widthMm: number;
  heightMm: number;
  orientation: 'portrait' | 'landscape';
  marginMm: number;
  gapMm: number;
  columns: number;
  barcodeHeightMm: number;
  fontSizePt: number;
  showBrandName: boolean;
  showLogo: boolean;
  showProductName: boolean;
  showCode: boolean;
  showPrice: boolean;
  showBorder: boolean;
  showVariant: boolean;
  brandText: string;
}

/** Display name of a variant: its own name or its attribute values. */
export function variantLabel(v: Pick<Variant, 'nameAr' | 'nameEn' | 'attributes' | 'isDefault'>, locale: 'ar' | 'en') {
  if (v.isDefault) return '';
  const own = locale === 'en' ? v.nameEn ?? v.nameAr : v.nameAr;
  if (own) return own;
  return v.attributes.map((a) => (locale === 'en' ? a.valueEn ?? a.valueAr : a.valueAr)).join(' / ');
}

export const nameOf = (x: { nameAr: string; nameEn: string | null } | null | undefined, locale: 'ar' | 'en') =>
  !x ? '' : locale === 'en' ? x.nameEn || x.nameAr : x.nameAr;
