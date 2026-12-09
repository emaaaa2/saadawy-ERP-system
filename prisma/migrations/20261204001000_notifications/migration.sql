-- Phase 15: notification centre.
-- Recipients belong to a user (removed with the user).
ALTER TABLE "notification_recipients" ADD CONSTRAINT "notification_recipients_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Inbox ordering.
CREATE INDEX "notifications_lastOccurredAt_idx" ON "notifications"("lastOccurredAt");

-- One row per subject: a repeat bumps the counter, it never adds a row (dedupeKey is already UNIQUE).
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_occurrences_positive" CHECK ("occurrences" >= 1);
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_dedupe_key_typed" CHECK (left("dedupeKey", length("type") + 1) = "type" || ':');
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_dates_ordered" CHECK ("lastOccurredAt" >= "createdAt" AND ("resolvedAt" IS NULL OR "resolvedAt" >= "createdAt"));
