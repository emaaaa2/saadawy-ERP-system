-- Return by item code when the customer has no invoice (lost receipt, or bought on the old system).
-- Such a return has no invoice and no invoice lines; the database itself insists on a supervisor's approval.
ALTER TABLE "returns" ALTER COLUMN "invoiceId" DROP NOT NULL;
ALTER TABLE "returns" ADD COLUMN "customerName" TEXT, ADD COLUMN "customerPhone" TEXT;
ALTER TABLE "return_items" ALTER COLUMN "salesItemId" DROP NOT NULL;

ALTER TABLE "returns" ADD CONSTRAINT "returns_without_invoice_approved"
  CHECK ("invoiceId" IS NOT NULL OR ("approvedById" IS NOT NULL AND "branchId" IS NOT NULL AND "exchangeInvoiceId" IS NULL));
