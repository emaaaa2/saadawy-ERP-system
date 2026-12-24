import { useQuery } from '@tanstack/react-query';
import { api } from '@/api';

export type OrderStatus =
  | 'NEW'
  | 'CONFIRMED'
  | 'PREPARING'
  | 'READY_TO_SHIP'
  | 'SHIPPED'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'CANCELLED'
  | 'REJECTED'
  | 'RETURNED_FULL'
  | 'RETURNED_PARTIAL'
  | 'CONFLICT';
export type CollectionStatus = 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' | 'PENDING_WITH_CARRIER' | 'COLLECTED_FROM_CARRIER' | 'REFUNDED';

type Tone = 'default' | 'success' | 'warning' | 'danger' | 'muted';
export const orderStatusTone: Record<OrderStatus, Tone> = {
  NEW: 'warning',
  CONFIRMED: 'default',
  PREPARING: 'default',
  READY_TO_SHIP: 'default',
  SHIPPED: 'default',
  OUT_FOR_DELIVERY: 'default',
  DELIVERED: 'success',
  CANCELLED: 'muted',
  REJECTED: 'danger',
  RETURNED_FULL: 'danger',
  RETURNED_PARTIAL: 'warning',
  CONFLICT: 'danger',
};
export const collectionTone: Record<CollectionStatus, Tone> = {
  UNPAID: 'muted',
  PARTIALLY_PAID: 'warning',
  PAID: 'success',
  PENDING_WITH_CARRIER: 'warning',
  COLLECTED_FROM_CARRIER: 'success',
  REFUNDED: 'muted',
};

export interface OrderRow {
  id: string;
  number: string;
  source: string;
  createdAt: string;
  customerName: string;
  phone: string;
  governorate: string;
  status: OrderStatus;
  collectionStatus: CollectionStatus;
  grandTotal: string;
  codDue: string;
  trackingNumber: string | null;
  shippingCompany: { name: string } | null;
  _count: { items: number };
}

export interface OrderDetail extends Omit<OrderRow, '_count'> {
  externalOrderId: string | null;
  customerId: string | null;
  customer: { id: string; code: number; name: string } | null;
  phone2: string | null;
  area: string | null;
  address: string;
  itemsTotal: string;
  discountTotal: string;
  shippingFee: string;
  shippingCost: string | null;
  prepaidAmount: string;
  depositApplied: string;
  voucherApplied: string;
  voucher: { code: string; amount: string } | null;
  codAmount: string;
  costTotal: string;
  refundable: string;
  customerNotes: string | null;
  internalNotes: string | null;
  cancelReason: string | null;
  version: number;
  createdByName: string | null;
  shippingCompanyId: string | null;
  items: {
    id: string;
    lineNo: number;
    variantId: string;
    nameSnapshot: string;
    quantity: number;
    unitPrice: string;
    discount: string;
    netTotal: string;
    unitCost: string | null;
    deliveredQty: number;
    returnedQty: number;
    variant: { product: { code: number }; barcodes: { value: string }[] };
  }[];
  statusHistory: { id: string; fromStatus: OrderStatus | null; toStatus: OrderStatus; collectionStatus: CollectionStatus | null; note: string | null; userName: string | null; createdAt: string }[];
  payments: { id: string; amount: string; reference: string | null; createdAt: string; userName: string | null; method: { nameAr: string; nameEn: string | null }; financialAccount: { name: string } }[];
  invoice: { id: string; number: string; returnedTotal: string; returnable: boolean } | null;
  settlementLines: { id: string; collected: string; fee: string; settlement: { id: string; number: string; settlementDate: string } }[];
}

export interface Carrier {
  id: string;
  name: string;
  phone: string | null;
  codFeePercent: string | null;
  status: 'ACTIVE' | 'INACTIVE';
  pendingCod: string;
  pendingCount: number;
  inTransit: number;
}

export const useCarriers = () => useQuery({ queryKey: ['carriers'], queryFn: ({ signal }) => api.get<Carrier[]>('/shipping/companies', signal) });

export interface Zone {
  id: string;
  governorate: string;
  isActive: boolean;
  customerFee: string | null;
  carrierCost: string | null;
}
export const useZones = () => useQuery({ queryKey: ['shipping-zones'], queryFn: ({ signal }) => api.get<Zone[]>('/shipping/zones', signal) });
