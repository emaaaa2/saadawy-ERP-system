-- Header documents for manual stock changes (damage / loss / expiry write-off / +- adjustment).
CREATE TABLE "inventory_adjustments" (
    "id" UUID NOT NULL,
    "number" TEXT NOT NULL,
    "branchId" UUID NOT NULL,
    "locationId" UUID NOT NULL,
    "type" "MovementType" NOT NULL,
    "reason" TEXT NOT NULL,
    "totalCost" DECIMAL(14,2) NOT NULL,
    "journalEntryId" UUID,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "inventory_adjustments_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "inventory_adjustments_number_key" ON "inventory_adjustments"("number");
CREATE INDEX "inventory_adjustments_branchId_createdAt_idx" ON "inventory_adjustments"("branchId", "createdAt");

-- Search helpers for products: variant attribute values (colour/flavour filters).
CREATE INDEX IF NOT EXISTS variant_attributes_value_trgm ON variant_attributes USING gin ("valueAr" gin_trgm_ops);
