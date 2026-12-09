-- Cash refunds from suppliers (the supplier owes us after a purchase return).
ALTER TYPE "FinancialTxnType" ADD VALUE IF NOT EXISTS 'SUPPLIER_REFUND';
ALTER TABLE "supplier_payments" ADD COLUMN "kind" VARCHAR(10) NOT NULL DEFAULT 'PAYMENT';
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_kind_check" CHECK ("kind" IN ('PAYMENT', 'REFUND'));
-- A refund is never applied to one purchase invoice.
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_refund_no_invoice" CHECK ("kind" = 'PAYMENT' OR "purchaseId" IS NULL);
