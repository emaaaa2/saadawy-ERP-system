-- Step 7: purchase vouchers accepted by the website too.
-- What the website was last told about a voucher (null = the website has never seen it):
--   sending  = being published (its answer is not known yet)      active  = usable on the website
--   held     = taken out of the website while a till uses it       release = its website order died: must be made usable again there
--   closed   = the website knows it can no longer be used
ALTER TABLE "purchase_vouchers"
  ADD COLUMN "websiteState" VARCHAR(10),
  ADD COLUMN "websiteHeldAt" TIMESTAMPTZ(3),
  ADD COLUMN "websiteOrder" VARCHAR(60),
  ADD CONSTRAINT "purchase_vouchers_website_state" CHECK ("websiteState" IS NULL OR "websiteState" IN ('sending', 'active', 'held', 'release', 'closed'));
CREATE INDEX "purchase_vouchers_websiteState_idx" ON "purchase_vouchers"("websiteState");

-- The voucher that paid (part of) an order. Its value is inside "prepaidAmount", next to money paid in advance.
ALTER TABLE "shipping_orders"
  ADD COLUMN "voucherId" UUID,
  ADD COLUMN "voucherApplied" DECIMAL(14,2) NOT NULL DEFAULT 0,
  ADD CONSTRAINT "shipping_orders_voucher_part" CHECK ("voucherApplied" >= 0 AND "voucherApplied" <= "prepaidAmount");
CREATE UNIQUE INDEX "shipping_orders_voucherId_key" ON "shipping_orders"("voucherId");
ALTER TABLE "shipping_orders" ADD CONSTRAINT "shipping_orders_voucherId_fkey" FOREIGN KEY ("voucherId") REFERENCES "purchase_vouchers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
