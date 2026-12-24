-- Purchase vouchers (owner, 2026-12-23): issued on a return instead of money, or by the shop; used once at the till.
CREATE TYPE "PurchaseVoucherStatus" AS ENUM ('ACTIVE', 'USED', 'EXPIRED', 'CANCELLED');
CREATE TYPE "PurchaseVoucherSource" AS ENUM ('RETURN', 'MANUAL');

CREATE TABLE "purchase_vouchers" (
    "id" UUID NOT NULL,
    "code" VARCHAR(20) NOT NULL,
    "status" "PurchaseVoucherStatus" NOT NULL DEFAULT 'ACTIVE',
    "source" "PurchaseVoucherSource" NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "customerId" UUID,
    "customerName" TEXT NOT NULL,
    "customerPhone" VARCHAR(20),
    "issuedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" DATE NOT NULL,
    "returnId" UUID,
    "branchId" UUID,
    "createdById" UUID NOT NULL,
    "issueJournalId" UUID,
    "notes" TEXT,
    "usedAt" TIMESTAMPTZ(3),
    "usedAmount" DECIMAL(14,2),
    "forfeitedAmount" DECIMAL(14,2),
    "closedAt" TIMESTAMPTZ(3),
    "closedById" UUID,
    "closeReason" TEXT,
    "closeJournalId" UUID,
    CONSTRAINT "purchase_vouchers_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "purchase_vouchers_amount_positive" CHECK ("amount" > 0),
    -- Used once: a used voucher always says how much was spent and how much was forfeited.
    CONSTRAINT "purchase_vouchers_used_complete" CHECK ("status" <> 'USED' OR ("usedAt" IS NOT NULL AND "usedAmount" IS NOT NULL AND "forfeitedAmount" IS NOT NULL)),
    CONSTRAINT "purchase_vouchers_closed" CHECK (("status" = 'ACTIVE') = ("closedAt" IS NULL))
);

CREATE UNIQUE INDEX "purchase_vouchers_code_key" ON "purchase_vouchers"("code");
CREATE UNIQUE INDEX "purchase_vouchers_returnId_key" ON "purchase_vouchers"("returnId");
CREATE INDEX "purchase_vouchers_customerPhone_status_idx" ON "purchase_vouchers"("customerPhone", "status");
CREATE INDEX "purchase_vouchers_customerId_status_idx" ON "purchase_vouchers"("customerId", "status");
CREATE INDEX "purchase_vouchers_status_expiresAt_idx" ON "purchase_vouchers"("status", "expiresAt");
CREATE INDEX "purchase_vouchers_issuedAt_idx" ON "purchase_vouchers"("issuedAt");
ALTER TABLE "purchase_vouchers" ADD CONSTRAINT "purchase_vouchers_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- The invoice a voucher paid (one invoice per voucher).
ALTER TABLE "sales_invoices" ADD COLUMN "voucherApplied" DECIMAL(14,2) NOT NULL DEFAULT 0, ADD COLUMN "voucherId" UUID;
CREATE UNIQUE INDEX "sales_invoices_voucherId_key" ON "sales_invoices"("voucherId");
ALTER TABLE "sales_invoices" ADD CONSTRAINT "sales_invoices_voucherId_fkey" FOREIGN KEY ("voucherId") REFERENCES "purchase_vouchers"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Part of a refund given back as a purchase voucher instead of money.
ALTER TABLE "returns" ADD COLUMN "voucherRefund" DECIMAL(14,2) NOT NULL DEFAULT 0;
