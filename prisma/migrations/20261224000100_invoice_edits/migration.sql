-- Editing a posted invoice (owner, 2026-12-24): admins only; number and date never change; every edit keeps the
-- invoice as it was before and after.
ALTER TABLE "sales_invoices" ADD COLUMN "editCount" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "invoice_edits" (
    "id" UUID NOT NULL,
    "invoiceId" UUID NOT NULL,
    "editNo" INTEGER NOT NULL,
    "before" JSONB NOT NULL,
    "after" JSONB NOT NULL,
    "reason" TEXT,
    "journalEntryId" UUID,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "invoice_edits_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "invoice_edits_invoiceId_editNo_key" ON "invoice_edits"("invoiceId", "editNo");
ALTER TABLE "invoice_edits" ADD CONSTRAINT "invoice_edits_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "sales_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE TRIGGER invoice_edits_immutable BEFORE UPDATE OR DELETE ON invoice_edits FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- An issued invoice keeps its number and issue date for ever, whatever the code does.
CREATE OR REPLACE FUNCTION invoice_identity_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."number" IS NOT NULL AND (NEW."number" IS DISTINCT FROM OLD."number" OR NEW."postedAt" IS DISTINCT FROM OLD."postedAt") THEN
    RAISE EXCEPTION 'The number and issue date of an invoice cannot change';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER sales_invoices_identity BEFORE UPDATE OF "number", "postedAt" ON sales_invoices FOR EACH ROW EXECUTE FUNCTION invoice_identity_guard();
