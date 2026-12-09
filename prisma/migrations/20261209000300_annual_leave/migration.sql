-- Annual (paid) leave: its own attendance status and a yearly balance per employee.
ALTER TYPE "AttendanceStatus" ADD VALUE IF NOT EXISTS 'ANNUAL_LEAVE';
ALTER TABLE "employees" ADD COLUMN "annualLeaveDays" INTEGER;
ALTER TABLE "employees" ADD CONSTRAINT "employees_annual_leave_days_check" CHECK ("annualLeaveDays" IS NULL OR "annualLeaveDays" BETWEEN 0 AND 60);
