-- Phase 13: employees, attendance, payroll adjustments, payroll runs (accrual on approval, payment from a cash box).

-- AlterTable
ALTER TABLE "payroll_adjustments" ADD COLUMN     "accountId" UUID,
ADD COLUMN     "journalEntryId" UUID;

-- AlterTable
ALTER TABLE "payroll_lines" ADD COLUMN     "paidAt" TIMESTAMPTZ(3),
ADD COLUMN     "paidById" UUID,
ADD COLUMN     "paymentJournalId" UUID;

-- AlterTable (no runs exist before this phase)
ALTER TABLE "payroll_runs" ADD COLUMN     "approvedAt" TIMESTAMPTZ(3),
ADD COLUMN     "createdById" UUID NOT NULL,
ADD COLUMN     "journalEntryId" UUID,
ADD COLUMN     "number" TEXT NOT NULL,
ADD COLUMN     "updatedAt" TIMESTAMPTZ(3) NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "payroll_runs_number_key" ON "payroll_runs"("number");

-- AddForeignKey
ALTER TABLE "payroll_runs" ADD CONSTRAINT "payroll_runs_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Sanity checks.
ALTER TABLE employees ADD CONSTRAINT employees_pay_valid CHECK (
  "baseSalary" >= 0 AND ("dailyHours" IS NULL OR ("dailyHours" > 0 AND "dailyHours" <= 24))
  AND ("monthlyLeaveDays" IS NULL OR "monthlyLeaveDays" BETWEEN 0 AND 31)
  AND ("commissionPercent" IS NULL OR "commissionPercent" BETWEEN 0 AND 100)
);
ALTER TABLE attendance ADD CONSTRAINT attendance_minutes_valid CHECK ("lateMinutes" >= 0 AND "overtimeMinutes" >= 0 AND ("checkOut" IS NULL OR "checkIn" IS NULL OR "checkOut" >= "checkIn"));
ALTER TABLE payroll_adjustments ADD CONSTRAINT payroll_adjustments_valid CHECK ("amount" > 0 AND "effectiveMonth" ~ '^\d{4}-(0[1-9]|1[0-2])$');
ALTER TABLE payroll_runs ADD CONSTRAINT payroll_runs_month_valid CHECK ("month" ~ '^\d{4}-(0[1-9]|1[0-2])$');
ALTER TABLE payroll_lines ADD CONSTRAINT payroll_lines_money_valid CHECK (
  "baseSalary" >= 0 AND "additions" >= 0 AND "deductions" >= 0 AND "netPay" = "baseSalary" + "additions" - "deductions"
);

-- Once a run is approved its lines are frozen: the only change left is recording each line's payment, once.
CREATE OR REPLACE FUNCTION payroll_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE run_status text;
BEGIN
  SELECT status INTO run_status FROM payroll_runs WHERE id = OLD."runId";
  IF run_status = 'DRAFT' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD."paidAt" IS NULL AND NEW."paidAt" IS NOT NULL
     AND NEW."runId" = OLD."runId" AND NEW."employeeId" = OLD."employeeId"
     AND NEW."baseSalary" = OLD."baseSalary" AND NEW."additions" = OLD."additions"
     AND NEW."deductions" = OLD."deductions" AND NEW."netPay" = OLD."netPay" AND NEW.breakdown = OLD.breakdown THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% on payroll_lines of an approved run is not allowed', TG_OP;
END $$;
CREATE TRIGGER payroll_lines_frozen BEFORE UPDATE OR DELETE ON payroll_lines FOR EACH ROW EXECUTE FUNCTION payroll_line_guard();

-- An adjustment taken by an approved run can no longer change or disappear.
CREATE OR REPLACE FUNCTION payroll_adjustment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."payrollLineId" IS NOT NULL AND EXISTS (
    SELECT 1 FROM payroll_lines l JOIN payroll_runs r ON r.id = l."runId" WHERE l.id = OLD."payrollLineId" AND r.status <> 'DRAFT'
  ) THEN
    RAISE EXCEPTION '% on a payroll adjustment included in an approved run is not allowed', TG_OP;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER payroll_adjustments_frozen BEFORE UPDATE OR DELETE ON payroll_adjustments FOR EACH ROW EXECUTE FUNCTION payroll_adjustment_guard();
