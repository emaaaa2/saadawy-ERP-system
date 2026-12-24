-- A cash box per cashier (old system: "خزنة كاشير (صابر)"): the shift's cash goes into the box of the user who
-- opened it, whichever till device they sell on. One box per user per branch.
ALTER TABLE "financial_accounts" ADD COLUMN "userId" UUID;
ALTER TABLE "financial_accounts" ADD CONSTRAINT "financial_accounts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "financial_accounts_userId_branchId_key" ON "financial_accounts"("userId", "branchId");
