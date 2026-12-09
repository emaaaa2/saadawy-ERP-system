-- Phase 11: treasury vouchers (transfer / deposit / withdrawal) and expense approval.

-- CreateEnum
CREATE TYPE "CashVoucherType" AS ENUM ('TRANSFER', 'DEPOSIT', 'WITHDRAWAL');

-- AlterTable
ALTER TABLE "expenses" ADD COLUMN     "approvedAt" TIMESTAMPTZ(3),
ADD COLUMN     "journalEntryId" UUID,
ADD COLUMN     "rejectReason" TEXT;

-- CreateTable
CREATE TABLE "cash_vouchers" (
    "id" UUID NOT NULL,
    "number" TEXT NOT NULL,
    "type" "CashVoucherType" NOT NULL,
    "fromAccountId" UUID,
    "toAccountId" UUID,
    "amount" DECIMAL(14,2) NOT NULL,
    "purpose" VARCHAR(30) NOT NULL,
    "description" TEXT NOT NULL,
    "journalEntryId" UUID,
    "branchId" UUID,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cash_vouchers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cash_vouchers_number_key" ON "cash_vouchers"("number");

-- CreateIndex
CREATE INDEX "cash_vouchers_type_createdAt_idx" ON "cash_vouchers"("type", "createdAt");

-- CreateIndex
CREATE INDEX "cash_vouchers_fromAccountId_idx" ON "cash_vouchers"("fromAccountId");

-- CreateIndex
CREATE INDEX "cash_vouchers_toAccountId_idx" ON "cash_vouchers"("toAccountId");

-- CreateIndex
CREATE INDEX "expenses_approval_createdAt_idx" ON "expenses"("approval", "createdAt");


ALTER TABLE cash_vouchers
  ADD CONSTRAINT cash_vouchers_amount_pos CHECK ("amount" > 0),
  ADD CONSTRAINT cash_vouchers_accounts_valid CHECK (
    ("type" = 'TRANSFER' AND "fromAccountId" IS NOT NULL AND "toAccountId" IS NOT NULL AND "fromAccountId" <> "toAccountId")
    OR ("type" = 'DEPOSIT' AND "toAccountId" IS NOT NULL AND "fromAccountId" IS NULL)
    OR ("type" = 'WITHDRAWAL' AND "fromAccountId" IS NOT NULL AND "toAccountId" IS NULL)
  );
CREATE TRIGGER cash_vouchers_immutable BEFORE UPDATE OR DELETE ON cash_vouchers FOR EACH ROW EXECUTE FUNCTION forbid_change();

ALTER TABLE expenses ADD CONSTRAINT expenses_amount_pos CHECK ("amount" > 0);
-- An approved expense always has its journal entry; a pending / rejected one never does.
ALTER TABLE expenses ADD CONSTRAINT expenses_journal_when_approved
  CHECK (("approval" = 'APPROVED') = ("journalEntryId" IS NOT NULL));
