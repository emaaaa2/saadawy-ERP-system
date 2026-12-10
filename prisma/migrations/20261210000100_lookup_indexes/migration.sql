-- Indexes for lookups that scanned whole tables: child rows by parent (Postgres does not index foreign keys),
-- plus date ranges used by reports.
CREATE INDEX "journal_lines_entryId_idx" ON "journal_lines"("entryId");
CREATE INDEX "purchase_items_purchaseId_idx" ON "purchase_items"("purchaseId");
CREATE INDEX "purchase_items_variantId_idx" ON "purchase_items"("variantId");
CREATE INDEX "purchase_receipts_purchaseId_idx" ON "purchase_receipts"("purchaseId");
CREATE INDEX "purchase_returns_purchaseId_idx" ON "purchase_returns"("purchaseId");
CREATE INDEX "return_items_returnId_idx" ON "return_items"("returnId");
CREATE INDEX "return_items_salesItemId_idx" ON "return_items"("salesItemId");
CREATE INDEX "return_items_variantId_idx" ON "return_items"("variantId");
CREATE INDEX "returns_createdAt_idx" ON "returns"("createdAt");
CREATE INDEX "shipping_order_items_orderId_idx" ON "shipping_order_items"("orderId");
CREATE INDEX "shipping_order_items_variantId_idx" ON "shipping_order_items"("variantId");
CREATE INDEX "shipping_orders_customerId_idx" ON "shipping_orders"("customerId");
CREATE INDEX "shipping_orders_shippingCompanyId_idx" ON "shipping_orders"("shippingCompanyId");
CREATE INDEX "sales_invoices_shiftId_idx" ON "sales_invoices"("shiftId");
CREATE INDEX "payments_methodId_idx" ON "payments"("methodId");
CREATE INDEX "payments_financialAccountId_idx" ON "payments"("financialAccountId");
CREATE INDEX "customer_addresses_customerId_idx" ON "customer_addresses"("customerId");
CREATE INDEX "product_images_productId_idx" ON "product_images"("productId");
CREATE INDEX "financial_transactions_journalEntryId_idx" ON "financial_transactions"("journalEntryId");
CREATE INDEX "payroll_lines_employeeId_idx" ON "payroll_lines"("employeeId");
CREATE INDEX "purchase_invoices_purchaseDate_idx" ON "purchase_invoices"("purchaseDate");
CREATE INDEX "attendance_workDate_idx" ON "attendance"("workDate");
