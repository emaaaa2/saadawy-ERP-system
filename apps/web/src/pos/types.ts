import { useQuery } from '@tanstack/react-query';
import { api } from '@/api';

export interface PaymentMethod {
  id: string;
  kind: 'CASH' | 'E_WALLET' | 'INSTAPAY' | 'CARD' | 'COD' | 'BANK_TRANSFER' | 'OTHER';
  nameAr: string;
  nameEn: string;
}

export interface ShiftSummary {
  id: string;
  number: string;
  status: 'OPEN' | 'CLOSING' | 'CLOSED';
  openedAt: string;
  closedAt: string | null;
  approvedAt: string | null;
  openingFloat: string;
  expectedCash: string | null;
  countedCash: string | null;
  difference: string | null;
  expectedNow: string | null;
  openedByName: string | null;
  closedByName: string | null;
  approvedByName: string | null;
  device: { code: string; name: string };
  cashAccount: { name: string; balance: string };
  sales: { invoices: number; total: string; discounts: string };
  refunds: { count: number; total: string; cash: string };
  byMethod: { methodId: string; nameAr: string; nameEn: string; kind: string; total: string; count: number }[];
}

export interface Device {
  id: string;
  code: string;
  name: string;
  status: string;
  branch: { code: string; nameAr: string };
  cashAccount: { id: string; name: string; balance: string } | null;
  openShift: { id: string; number: string } | null;
}

export interface InvoiceItem {
  id: string;
  lineNo: number;
  variantId: string;
  quantity: number;
  returnedQty: number;
  unitPrice: string;
  lineDiscount: string;
  allocatedInvoiceDiscount: string;
  netTotal: string;
  unitCost?: string;
  nameSnapshot: string;
  refundedAmount: string;
  variant: { id: string; barcodes: { value: string }[]; product: { id: string; code: number } };
}

export interface Invoice {
  id: string;
  number: string;
  status: 'POSTED' | 'CANCELLED';
  postedAt: string;
  customerName: string | null;
  customerPhone: string | null;
  customer: { id: string; code: number; name: string; phone: string | null } | null;
  subtotal: string;
  lineDiscountTotal: string;
  invoiceDiscountTotal: string;
  grandTotal: string;
  paidTotal: string;
  changeDue: string;
  creditTotal: string;
  returnedTotal: string;
  costTotal?: string;
  profit?: string;
  printCount: number;
  notes: string | null;
  createdByName: string | null;
  salespersonName?: string | null;
  discountApprovedByName: string | null;
  cancelReason: string | null;
  device: { code: string; name: string } | null;
  shift: { number: string } | null;
  branch: { code: string; nameAr: string; nameEn: string | null; address: string | null; phone: string | null };
  items: InvoiceItem[];
  payments: { id: string; amount: string; reference: string | null; method: { id: string; kind: string; nameAr: string; nameEn: string } }[];
  returns: { id: string; number: string; createdAt: string; kind: string; refundTotal: string; cashRefund: string; exchangeCredit: string; reason: string; createdByName: string | null }[];
}

export const usePaymentMethods = () =>
  useQuery({ queryKey: ['payment-methods'], queryFn: ({ signal }) => api.get<PaymentMethod[]>('/pos/payment-methods', signal), staleTime: Infinity });

export interface ReceiptSettings {
  paper: '80' | '58' | 'A4';
  showLogo: boolean;
  header: string;
  footer: string;
  showCashier: boolean;
  returnPolicy: string;
}

export const useReceiptSettings = () =>
  useQuery({ queryKey: ['settings', 'printing.receipt'], queryFn: ({ signal }) => api.get<{ value: ReceiptSettings }>('/settings/printing.receipt', signal).then((r) => r.value) });

export interface PosRules {
  autoPrintReceipt: boolean;
  returnWindowDays: number;
}
export const usePosRules = () =>
  useQuery({ queryKey: ['settings', 'pos.rules'], queryFn: ({ signal }) => api.get<{ value: PosRules }>('/settings/pos.rules', signal).then((r) => r.value) });

export interface CompanyInfo {
  nameAr: string;
  nameEn: string | null;
  phone: string;
  address: string;
  taxNumber: string;
  commercialRegister: string;
  website: string;
}
export const useCompany = () =>
  useQuery({ queryKey: ['settings', 'general.company'], queryFn: ({ signal }) => api.get<{ value: CompanyInfo }>('/settings/general.company', signal).then((r) => r.value), staleTime: 300_000 });

export const newKey = () => crypto.randomUUID();
