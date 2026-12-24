-- At closing the cashier also counts what the wallet, InstaPay and each card machine show for the shift:
-- [{ methodId, nameAr, nameEn, expected, counted, difference }]. Recorded for review; only cash differences are booked.
ALTER TABLE "shifts" ADD COLUMN "methodCounts" JSONB;
