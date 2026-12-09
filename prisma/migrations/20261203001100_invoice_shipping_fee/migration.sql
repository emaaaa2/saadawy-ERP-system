-- Phase 12: invoices created when a shipping order is delivered carry the shipping fee (revenue 4200).
ALTER TABLE "sales_invoices" ADD COLUMN "shippingFee" DECIMAL(14,2) NOT NULL DEFAULT 0;
ALTER TABLE "sales_invoices" ADD CONSTRAINT sales_invoices_shipping_fee_valid CHECK ("shippingFee" >= 0);
