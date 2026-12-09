-- Phase 9: suppliers' opening balances & payments, purchase landed costs and running totals, cash box balances.

-- AlterTable
ALTER TABLE "financial_accounts" ADD COLUMN     "balance" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN     "isDefault" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "purchase_invoices" ADD COLUMN     "paidTotal" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN     "receivedTotal" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN     "returnedTotal" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN     "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "purchase_items" ADD COLUMN     "allocatedDiscount" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN     "allocatedExtra" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN     "landedTotal" DECIMAL(14,2),
ADD COLUMN     "lineNo" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "receivedValue" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN     "returnedQty" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "returnedValue" DECIMAL(14,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "purchase_receipts" ADD COLUMN     "journalEntryId" UUID,
ADD COLUMN     "totalValue" DECIMAL(14,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "purchase_returns" ADD COLUMN     "journalEntryId" UUID;

-- AlterTable
ALTER TABLE "suppliers" ADD COLUMN     "openingBalance" DECIMAL(14,2) NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "supplier_payments" (
    "id" UUID NOT NULL,
    "number" TEXT NOT NULL,
    "supplierId" UUID NOT NULL,
    "purchaseId" UUID,
    "accountId" UUID NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "paidAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reference" TEXT,
    "notes" TEXT,
    "journalEntryId" UUID,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "supplier_payments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "supplier_payments_number_key" ON "supplier_payments"("number");

-- CreateIndex
CREATE INDEX "supplier_payments_supplierId_paidAt_idx" ON "supplier_payments"("supplierId", "paidAt");

-- CreateIndex
CREATE INDEX "supplier_payments_purchaseId_idx" ON "supplier_payments"("purchaseId");

-- AddForeignKey
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "purchase_invoices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Guarantees (application enforces the same rules first)
ALTER TABLE "financial_accounts"
  ADD CONSTRAINT financial_accounts_balance_nonneg CHECK ("allowNegative" OR "balance" >= 0);
ALTER TABLE "purchase_items"
  ADD CONSTRAINT purchase_items_returned_valid CHECK ("returnedQty" >= 0 AND "returnedQty" <= "receivedQty");
ALTER TABLE "purchase_invoices"
  ADD CONSTRAINT purchase_invoices_totals_nonneg CHECK ("receivedTotal" >= 0 AND "returnedTotal" >= 0 AND "paidTotal" >= 0);
ALTER TABLE "supplier_payments"
  ADD CONSTRAINT supplier_payments_amount_pos CHECK ("amount" > 0);
CREATE TRIGGER supplier_payments_immutable BEFORE UPDATE OR DELETE ON supplier_payments
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
