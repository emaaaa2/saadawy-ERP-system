-- Phase 16: website sync (transactional outbox).
ALTER TABLE "product_variants" ADD COLUMN "websiteVariantId" UUID;
CREATE UNIQUE INDEX "product_variants_websiteVariantId_key" ON "product_variants"("websiteVariantId");

-- Coalescing: at most one PENDING event per subject; later changes ride on it (the worker sends the latest value).
CREATE UNIQUE INDEX "outbox_events_pending_coalesce" ON "outbox_events"("coalesceKey") WHERE status = 'PENDING' AND "coalesceKey" IS NOT NULL;
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_attempts_nonneg" CHECK ("attempts" >= 0);
ALTER TABLE "integration_events" ADD CONSTRAINT "integration_events_status_valid" CHECK (status IN ('RECEIVED', 'PROCESSED', 'CONFLICT', 'FAILED', 'IGNORED'));

-- Every change of a published variant's stock or reservation queues a stock push, in the same transaction:
-- nothing can change stock without the website hearing about it, and nothing is sent for a rolled-back change.
CREATE OR REPLACE FUNCTION outbox_stock_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."onHand" = OLD."onHand" AND NEW."reserved" = OLD."reserved" THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM product_variants v JOIN products p ON p.id = v."productId" WHERE v.id = NEW."variantId" AND p."publishOnWebsite") THEN
    INSERT INTO outbox_events (id, topic, "aggregateType", "aggregateId", payload, "coalesceKey", destination, status, attempts, "nextAttemptAt", "createdAt")
    VALUES (gen_random_uuid(), 'stock.changed', 'ProductVariant', NEW."variantId", '{}'::jsonb, 'stock:' || NEW."variantId", 'WEBSITE', 'PENDING', 0, now(), now())
    ON CONFLICT ("coalesceKey") WHERE status = 'PENDING' AND "coalesceKey" IS NOT NULL DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER inventory_balances_outbox AFTER INSERT OR UPDATE OF "onHand", "reserved" ON inventory_balances
  FOR EACH ROW EXECUTE FUNCTION outbox_stock_changed();

-- Price / publishing changes of a product the website shows (or just stopped showing).
CREATE OR REPLACE FUNCTION outbox_product_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW."publishOnWebsite" OR OLD."publishOnWebsite") AND (
       NEW."salePrice" IS DISTINCT FROM OLD."salePrice" OR NEW."publishOnWebsite" IS DISTINCT FROM OLD."publishOnWebsite"
       OR NEW.status IS DISTINCT FROM OLD.status OR NEW."websiteReserveQty" IS DISTINCT FROM OLD."websiteReserveQty") THEN
    INSERT INTO outbox_events (id, topic, "aggregateType", "aggregateId", payload, "coalesceKey", destination, status, attempts, "nextAttemptAt", "createdAt")
    VALUES (gen_random_uuid(), 'product.changed', 'Product', NEW.id, '{}'::jsonb, 'product:' || NEW.id, 'WEBSITE', 'PENDING', 0, now(), now())
    ON CONFLICT ("coalesceKey") WHERE status = 'PENDING' AND "coalesceKey" IS NOT NULL DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER products_outbox AFTER UPDATE ON products FOR EACH ROW EXECUTE FUNCTION outbox_product_changed();

-- Status of an order that came from the website goes back to the website (ERP owns orders after import).
CREATE OR REPLACE FUNCTION outbox_order_status() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source = 'WEBSITE' AND NEW."externalOrderId" IS NOT NULL AND NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO outbox_events (id, topic, "aggregateType", "aggregateId", payload, "coalesceKey", destination, status, attempts, "nextAttemptAt", "createdAt")
    VALUES (gen_random_uuid(), 'order.status_changed', 'ShippingOrder', NEW.id, '{}'::jsonb, 'order:' || NEW.id, 'WEBSITE', 'PENDING', 0, now(), now())
    ON CONFLICT ("coalesceKey") WHERE status = 'PENDING' AND "coalesceKey" IS NOT NULL DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER shipping_orders_outbox AFTER UPDATE OF status ON shipping_orders FOR EACH ROW EXECUTE FUNCTION outbox_order_status();
