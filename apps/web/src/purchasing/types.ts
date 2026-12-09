import { useQuery } from '@tanstack/react-query';
import { api } from '@/api';

export interface Supplier {
  id: string;
  code: number;
  name: string;
  companyName: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  paymentTermsDays: number | null;
  notes: string | null;
  openingBalance: string;
  status: 'ACTIVE' | 'INACTIVE' | 'ARCHIVED';
  balance: string;
  overdueAmount?: string;
  overdueInvoices?: number;
  totals?: { purchases: string; returns: string; payments: string; invoices: number };
}

export type PurchaseStatus = 'DRAFT' | 'ORDERED' | 'PARTIALLY_RECEIVED' | 'RECEIVED' | 'CANCELLED';

export interface PurchaseItem {
  id: string;
  lineNo: number;
  variantId: string;
  quantity: number;
  receivedQty: number;
  returnedQty: number;
  unitCost: string;
  discount: string;
  allocatedDiscount: string;
  allocatedExtra: string;
  landedTotal: string | null;
  landedUnitCost: string | null;
  receivedValue: string;
  batchNumber: string | null;
  expiryDate: string | null;
  variant: {
    id: string;
    nameAr: string | null;
    isDefault: boolean;
    attributes: { type: string; valueAr: string; valueEn: string | null }[];
    barcodes: { value: string }[];
    product: { id: string; code: number; nameAr: string; nameEn: string | null; tracksExpiry: boolean };
  };
}

export interface Purchase {
  id: string;
  number: string;
  supplierId: string;
  supplier: { id: string; code: number; name: string; paymentTermsDays?: number | null };
  supplierInvoiceNo: string | null;
  purchaseDate: string;
  dueDate: string | null;
  status: PurchaseStatus;
  subtotal: string;
  discountTotal: string;
  extraCosts: string;
  grandTotal: string;
  receivedTotal: string;
  returnedTotal: string;
  paidTotal: string;
  payableNow: string;
  remaining: string;
  notes: string | null;
  version: number;
  createdAt: string;
  items?: PurchaseItem[];
  receipts?: { id: string; receivedAt: string; totalValue: string; lines: { itemId: string; quantity: number; value: string }[] }[];
  returns?: { id: string; number: string; createdAt: string; total: string; reason: string | null }[];
  payments?: { id: string; number: string; paidAt: string; amount: string; reference: string | null; account: { name: string } }[];
  _count?: { items: number };
}

export interface FinancialAccount {
  id: string;
  name: string;
  type: string;
  isDefault: boolean;
  branch: { code: string; nameAr: string } | null;
  balance: string | null;
}

export const useFinancialAccounts = () =>
  useQuery({ queryKey: ['financial-accounts'], queryFn: ({ signal }) => api.get<FinancialAccount[]>('/financial-accounts', signal) });

export const useSuppliers = (q = '') =>
  useQuery({ queryKey: ['suppliers', q], queryFn: ({ signal }) => api.get<Supplier[]>(`/suppliers${q ? `?q=${encodeURIComponent(q)}` : ''}`, signal) });

export const statusTone: Record<PurchaseStatus, 'default' | 'success' | 'warning' | 'danger' | 'muted'> = {
  DRAFT: 'muted',
  ORDERED: 'default',
  PARTIALLY_RECEIVED: 'warning',
  RECEIVED: 'success',
  CANCELLED: 'danger',
};
