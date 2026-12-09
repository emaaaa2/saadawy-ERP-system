-- Phase 10: POS — exchange credit, returns bookkeeping, shift opening/closing.

-- AlterTable
ALTER TABLE "returns" ADD COLUMN     "branchId" UUID,
ADD COLUMN     "cashRefund" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN     "deviceId" UUID,
ADD COLUMN     "exchangeCredit" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN     "journalEntryId" UUID,
ADD COLUMN     "refundAccountId" UUID,
ADD COLUMN     "shiftId" UUID;

-- AlterTable
ALTER TABLE "sales_invoices" ADD COLUMN     "creditTotal" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN     "heldLabel" TEXT,
ADD COLUMN     "returnedTotal" DECIMAL(14,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "shifts" ADD COLUMN     "journalEntryId" UUID,
ADD COLUMN     "openingSystemCash" DECIMAL(14,2);


-- One open shift per cashier device.
CREATE UNIQUE INDEX shifts_one_open_per_device ON shifts ("deviceId") WHERE status IN ('OPEN', 'CLOSING');

-- Money already refunded/credited can never exceed what the customer paid for the invoice.
ALTER TABLE sales_invoices
  ADD CONSTRAINT sales_invoices_returned_valid CHECK ("returnedTotal" >= 0 AND "returnedTotal" <= "grandTotal"),
  ADD CONSTRAINT sales_invoices_money_nonneg CHECK ("grandTotal" >= 0 AND "paidTotal" >= 0 AND "changeDue" >= 0 AND "creditTotal" >= 0);
ALTER TABLE return_items ADD CONSTRAINT return_items_refund_nonneg CHECK ("refundAmount" >= 0);

-- Payments and returns are documents: corrections are new documents, never edits.
CREATE TRIGGER payments_immutable BEFORE UPDATE OR DELETE ON payments FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER returns_immutable BEFORE UPDATE OR DELETE ON returns FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER return_items_immutable BEFORE UPDATE OR DELETE ON return_items FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Fast invoice search.
CREATE INDEX IF NOT EXISTS sales_invoices_number_trgm ON sales_invoices USING gin (number gin_trgm_ops);
CREATE INDEX IF NOT EXISTS sales_invoices_customer_name_trgm ON sales_invoices USING gin ("customerName" gin_trgm_ops);
