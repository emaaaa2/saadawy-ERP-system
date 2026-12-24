-- Deposits and withdrawals record who took or brought the money (old system's "اسم الساحب/المودع").
ALTER TABLE "cash_vouchers" ADD COLUMN "personName" TEXT;
