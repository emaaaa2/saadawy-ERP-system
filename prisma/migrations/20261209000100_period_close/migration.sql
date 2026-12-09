-- Accounting period close: entries dated on or before the latest active close are refused by the database.
CREATE TABLE "period_closes" (
  "id" UUID NOT NULL,
  "closedThrough" DATE NOT NULL,
  "note" TEXT,
  "closedById" UUID NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reopenedAt" TIMESTAMPTZ(3),
  "reopenedById" UUID,
  "reopenReason" TEXT,
  CONSTRAINT "period_closes_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "period_closes_closedThrough_idx" ON "period_closes"("closedThrough");
-- At most one active close per date.
CREATE UNIQUE INDEX "period_closes_active_key" ON "period_closes"("closedThrough") WHERE "reopenedAt" IS NULL;

-- Closes are never deleted and only the reopen columns may change.
CREATE OR REPLACE FUNCTION period_closes_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'period_closes rows cannot be deleted';
  END IF;
  IF NEW."closedThrough" <> OLD."closedThrough" OR NEW."closedById" <> OLD."closedById" OR NEW."createdAt" <> OLD."createdAt"
     OR OLD."reopenedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'a period close can only be reopened once, never edited';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER period_closes_guard BEFORE UPDATE OR DELETE ON "period_closes"
  FOR EACH ROW EXECUTE FUNCTION period_closes_guard();

CREATE OR REPLACE FUNCTION assert_period_open() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE locked DATE;
BEGIN
  SELECT MAX("closedThrough") INTO locked FROM "period_closes" WHERE "reopenedAt" IS NULL;
  IF locked IS NOT NULL AND NEW."entryDate" <= locked THEN
    RAISE EXCEPTION 'PERIOD_CLOSED: entry dated % is in a closed period (closed through %)', NEW."entryDate", locked;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER journal_entries_period_open BEFORE INSERT OR UPDATE OF "entryDate" ON "journal_entries"
  FOR EACH ROW EXECUTE FUNCTION assert_period_open();

-- New permissions for roles that already exist (the seed only fills roles it creates).
INSERT INTO "permissions" ("key", "module", "nameAr", "nameEn") VALUES
  ('finance.period.close', 'finance', 'إقفال الفترات المحاسبية', 'Close accounting periods'),
  ('finance.period.reopen', 'finance', 'إعادة فتح فترة مقفولة', 'Reopen a closed period')
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "role_permissions" ("roleId", "permissionKey")
  SELECT r."id", p.k FROM "roles" r
  CROSS JOIN (VALUES ('finance.period.close'), ('finance.period.reopen')) AS p(k)
  WHERE r."key" IN ('SUPER_ADMIN', 'OWNER') OR (r."key" = 'ACCOUNTANT' AND p.k = 'finance.period.close')
ON CONFLICT DO NOTHING;
