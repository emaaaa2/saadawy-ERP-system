-- Held invoices that are discarded become CANCELLED without ever having had a number.
-- Posted invoices must have a number; drafts / held invoices must not.
ALTER TABLE sales_invoices DROP CONSTRAINT IF EXISTS sales_invoices_number_when_posted;
ALTER TABLE sales_invoices ADD CONSTRAINT sales_invoices_number_when_posted
  CHECK ((status <> 'POSTED' OR number IS NOT NULL) AND (status NOT IN ('DRAFT', 'HELD') OR number IS NULL));
