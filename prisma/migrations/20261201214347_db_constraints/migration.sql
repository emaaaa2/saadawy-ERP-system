-- SAADAWY ERP — database-level guarantees Prisma cannot express.
-- Applied as a hand-written migration right after the initial Prisma migration.
-- These are the last line of defence: the application enforces the same rules first.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ── Inventory: never negative, reserved never exceeds on-hand ──
ALTER TABLE inventory_balances
  ADD CONSTRAINT inventory_balances_on_hand_nonneg CHECK ("onHand" >= 0),
  ADD CONSTRAINT inventory_balances_reserved_valid CHECK ("reserved" >= 0 AND "reserved" <= "onHand");
ALTER TABLE batch_balances
  ADD CONSTRAINT batch_balances_on_hand_nonneg CHECK ("onHand" >= 0);
ALTER TABLE inventory_movements
  ADD CONSTRAINT inventory_movements_qty_nonzero CHECK ("quantity" <> 0),
  ADD CONSTRAINT inventory_movements_balance_nonneg CHECK ("balanceAfter" >= 0);

-- ── Sales / purchases: positive quantities, sane money ──
ALTER TABLE sales_items
  ADD CONSTRAINT sales_items_qty_pos CHECK ("quantity" > 0),
  ADD CONSTRAINT sales_items_returned_valid CHECK ("returnedQty" >= 0 AND "returnedQty" <= "quantity"),
  ADD CONSTRAINT sales_items_money_nonneg CHECK ("unitPrice" >= 0 AND "netTotal" >= 0 AND "unitCost" >= 0);
ALTER TABLE purchase_items
  ADD CONSTRAINT purchase_items_qty_pos CHECK ("quantity" > 0),
  ADD CONSTRAINT purchase_items_received_valid CHECK ("receivedQty" >= 0 AND "receivedQty" <= "quantity");
ALTER TABLE return_items
  ADD CONSTRAINT return_items_qty_pos CHECK ("quantity" > 0);
ALTER TABLE shipping_order_items
  ADD CONSTRAINT shipping_order_items_qty_pos CHECK ("quantity" > 0),
  ADD CONSTRAINT shipping_order_items_returned_valid CHECK ("returnedQty" >= 0 AND "returnedQty" <= "quantity");
ALTER TABLE products
  ADD CONSTRAINT products_code_min CHECK ("code" >= 1000),
  ADD CONSTRAINT products_discount_range CHECK ("maxDiscountPercent" BETWEEN 0 AND 100);

-- A posted invoice must have a number; drafts must not consume one.
ALTER TABLE sales_invoices
  ADD CONSTRAINT sales_invoices_number_when_posted
  CHECK (("status" IN ('POSTED','CANCELLED')) = ("number" IS NOT NULL));

-- Exactly one default variant per product.
CREATE UNIQUE INDEX product_variants_one_default ON product_variants ("productId") WHERE "isDefault";

-- ── Double-entry: each journal line is a debit XOR a credit ──
ALTER TABLE journal_lines
  ADD CONSTRAINT journal_lines_one_side CHECK (
    "debit" >= 0 AND "credit" >= 0 AND (("debit" > 0) <> ("credit" > 0))
  );

-- Balanced entry check, deferred to COMMIT so lines can be inserted one by one.
CREATE OR REPLACE FUNCTION assert_journal_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d numeric; c numeric; eid uuid;
BEGIN
  eid := COALESCE(NEW."entryId", OLD."entryId");
  SELECT COALESCE(SUM("debit"),0), COALESCE(SUM("credit"),0) INTO d, c
    FROM journal_lines WHERE "entryId" = eid;
  IF d <> c THEN
    RAISE EXCEPTION 'Journal entry % is not balanced (debit %, credit %)', eid, d, c;
  END IF;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER journal_lines_balanced
  AFTER INSERT OR UPDATE OR DELETE ON journal_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_journal_balanced();

-- Posted journal lines are immutable: corrections are reversing entries.
CREATE OR REPLACE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% on % is not allowed (append-only table)', TG_OP, TG_TABLE_NAME;
END $$;

CREATE TRIGGER journal_lines_immutable BEFORE UPDATE OR DELETE ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER inventory_movements_immutable BEFORE UPDATE OR DELETE ON inventory_movements
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER financial_transactions_immutable BEFORE UPDATE OR DELETE ON financial_transactions
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER audit_logs_immutable BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Belt and braces: the application DB role cannot rewrite history even without triggers.
-- (Role names are created by the installer; see DEPLOYMENT.md.)
-- REVOKE UPDATE, DELETE ON audit_logs, journal_lines, inventory_movements, financial_transactions FROM saadawy_app;

-- ── Search performance ──
CREATE INDEX products_name_ar_trgm ON products USING gin ("nameAr" gin_trgm_ops);
CREATE INDEX products_name_en_trgm ON products USING gin ("nameEn" gin_trgm_ops);
CREATE INDEX customers_name_trgm  ON customers USING gin ("name" gin_trgm_ops);
CREATE INDEX batches_expiry_open  ON batches ("expiryDate") WHERE "expiryDate" IS NOT NULL;
CREATE INDEX outbox_pending       ON outbox_events ("nextAttemptAt") WHERE "status" IN ('PENDING','FAILED');
