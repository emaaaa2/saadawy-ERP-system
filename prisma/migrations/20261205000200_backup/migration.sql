-- Phase 17: backups — copies, sealed manifest, restore-test result and retention.
ALTER TABLE "backup_logs"
  ADD COLUMN "name" VARCHAR(120),
  ADD COLUMN "copies" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "manifest" JSONB,
  ADD COLUMN "verifiedAt" TIMESTAMPTZ(3),
  ADD COLUMN "verifyResult" JSONB,
  ADD COLUMN "prunedAt" TIMESTAMPTZ(3);

CREATE UNIQUE INDEX "backup_logs_name_key" ON "backup_logs"("name");
CREATE INDEX "backup_logs_kind_status_idx" ON "backup_logs"("kind", "status");

ALTER TABLE "backup_logs" ADD CONSTRAINT "backup_logs_kind_check"
  CHECK ("kind" IN ('AUTO', 'MANUAL', 'PRE_RESTORE', 'RESTORE'));
ALTER TABLE "backup_logs" ADD CONSTRAINT "backup_logs_target_check"
  CHECK ("target" IN ('LOCAL', 'SECONDARY', 'CLOUD'));
