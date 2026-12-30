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
  /** Wallet / InstaPay / card machines: expected for the shift, and what was counted at closing. */
  methods: { methodId: string; nameAr: string; nameEn: string; kind: string; expected: string; counted: string | null; difference: string | null }[];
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

/** An invoice as kept in its edit history. */
export interface InvoiceSnapshot {
  lines: { code: number; name: string; quantity: number; unitPrice: string; discount: string; net: string }[];
  discount: string;
  total: string;
  payments: { method: string; account: string; amount: string; reference: string | null }[];
  customerName: string | null;
  customerPhone: string | null;
  salesperson: string | null;
}

/** What the till gets when an admin opens an issued invoice from the invoice-number box. */
export interface InvoiceForEdit {
  invoice: Invoice;
  stock: Record<string, number>;
  cashAccountId: string | null;
  cashBoxes: { id: string; name: string }[];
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
  voucherApplied: string;
  voucher: { code: string; amount: string } | null;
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
  channel: 'POS' | 'SHIPPING' | 'WEBSITE';
  editCount: number;
  edits: { id: string; editNo: number; createdAt: string; createdByName: string | null; reason: string | null; before: InvoiceSnapshot; after: InvoiceSnapshot }[];
  salespersonId: string | null;
  invoiceDiscountType: 'PERCENT' | 'AMOUNT' | null;
  invoiceDiscountValue: string | null;
  payments: { id: string; amount: string; reference: string | null; method: { id: string; kind: string; nameAr: string; nameEn: string } }[];
  returns: { id: string; number: string; createdAt: string; kind: string; refundTotal: string; cashRefund: string; exchangeCredit: string; voucherRefund: string; reason: string; createdByName: string | null }[];
}

export const usePaymentMethods = () =>
  useQuery({ queryKey: ['payment-methods'], queryFn: ({ signal }) => api.get<PaymentMethod[]>('/pos/payment-methods', signal), staleTime: Infinity });

export type ReceiptPart = { key: string; show: boolean };
/** What the receipt prints, in order; the server keeps every list complete (see receipt-layout.ts in the API). */
export type ReceiptFields = Record<'blocks' | 'header' | 'details' | 'columns' | 'summary', ReceiptPart[]>;
export interface ReceiptSettings {
  paper: '80' | '58' | 'A4';
  /** Printed width on the 80 mm roll. */
  widthMm: number;
  header: string;
  footer: string;
  returnPolicy: string;
  qrLinkId: string | null;
  qrCaption: string;
  fields: ReceiptFields;
}

/** Receipt settings with the address its QR code carries, loaded together so a receipt never prints before its code is ready. */
export const useReceiptSettings = () =>
  useQuery({
    queryKey: ['settings', 'printing.receipt', 'layout'],
    queryFn: async ({ signal }) => {
      const { value } = await api.get<{ value: ReceiptSettings }>('/settings/printing.receipt', signal);
      // A receipt without its code is better than no receipt.
      const qrUrl = value.qrLinkId ? await api.get<{ url: string | null }>('/qr-links/receipt', signal).then((r) => r.url, () => null) : null;
      return { ...value, qrUrl };
    },
  });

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

/** Purchase voucher as the server presents it. */
export interface PurchaseVoucher {
  id: string;
  code: string;
  status: 'ACTIVE' | 'USED' | 'EXPIRED' | 'CANCELLED';
  source: 'RETURN' | 'MANUAL';
  amount: string;
  customerId: string | null;
  customerName: string;
  customerPhone: string | null;
  issuedAt: string;
  expiresAt: string;
  returnId: string | null;
  notes: string | null;
  usedAt: string | null;
  usedAmount: string | null;
  forfeitedAmount: string | null;
  usedOn: { id: string; number: string | null } | null;
  /** The website order that used it (before delivery there is no invoice yet). */
  usedOnOrder: { id: string; number: string } | null;
  closedAt: string | null;
  closeReason: string | null;
}

/** Default last day of a new voucher: three months from today (the cashier can change it). */
export const defaultVoucherExpiry = () => {
  const d = new Date(Date.parse(`${new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' })}T00:00:00Z`));
  d.setUTCMonth(d.getUTCMonth() + 3);
  return d.toISOString().slice(0, 10);
};
