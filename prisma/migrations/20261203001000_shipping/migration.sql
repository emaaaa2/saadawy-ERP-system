-- Phase 12: shipping orders (reservation → shipped → delivered / returned), collection and carrier settlements.

-- AlterTable
ALTER TABLE "shipping_order_items" ADD COLUMN     "deliveredQty" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "lineNo" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "nameSnapshot" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "netTotal" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN     "unitCost" DECIMAL(14,4);

-- AlterTable
ALTER TABLE "shipping_orders" ADD COLUMN     "cancelReason" TEXT,
ADD COLUMN     "codDue" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN     "costTotal" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN     "deliveredAt" TIMESTAMPTZ(3),
ADD COLUMN     "depositApplied" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN     "shippedAt" TIMESTAMPTZ(3);

-- A unit is either still with the carrier, delivered, or back in stock — never counted twice.
ALTER TABLE shipping_order_items
  ADD CONSTRAINT shipping_order_items_delivered_valid CHECK ("deliveredQty" >= 0 AND "deliveredQty" + "returnedQty" <= "quantity"),
  ADD CONSTRAINT shipping_order_items_money_valid CHECK ("unitPrice" >= 0 AND "discount" >= 0 AND "netTotal" >= 0);

ALTER TABLE shipping_orders
  ADD CONSTRAINT shipping_orders_money_valid CHECK (
    "itemsTotal" >= 0 AND "discountTotal" >= 0 AND "shippingFee" >= 0 AND "grandTotal" >= 0
    AND "prepaidAmount" >= 0 AND "depositApplied" >= 0 AND "depositApplied" <= "prepaidAmount"
    AND "codDue" >= 0 AND "costTotal" >= 0
  );

-- Settlements are financial documents: never edited or deleted (a mistake is corrected by a new document).
ALTER TABLE shipping_settlements ADD CONSTRAINT shipping_settlements_fees_valid CHECK ("grossCollected" >= 0 AND "fees" >= 0);
ALTER TABLE shipping_settlement_lines ADD CONSTRAINT shipping_settlement_lines_valid CHECK ("collected" >= 0 AND "fee" >= 0);
CREATE TRIGGER shipping_settlements_immutable BEFORE UPDATE OR DELETE ON shipping_settlements FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER shipping_settlement_lines_immutable BEFORE UPDATE OR DELETE ON shipping_settlement_lines FOR EACH ROW EXECUTE FUNCTION forbid_change();
-- One settlement line per order, ever: the same COD can never be collected twice.
CREATE UNIQUE INDEX shipping_settlement_lines_order_once ON shipping_settlement_lines("orderId");

-- Reservations: positive quantity.
ALTER TABLE stock_reservations ADD CONSTRAINT stock_reservations_qty_pos CHECK ("quantity" > 0);
