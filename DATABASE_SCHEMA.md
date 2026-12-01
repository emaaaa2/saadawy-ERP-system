# SAADAWY ERP — تصميم قاعدة البيانات

> الحالة: **مسودة للمراجعة**. المصدر الفعلي: [`prisma/schema.prisma`](prisma/schema.prisma) (73 جدولًا، تم التحقق منه بـ `prisma validate`) + القيود الإضافية في [`prisma/sql/constraints.sql`](prisma/sql/constraints.sql).

## 1. القواعد العامة

| القاعدة | التطبيق |
|---|---|
| المعرفات | `UUID v7` لكل جدول + أرقام ظاهرة منفصلة (كود صنف، رقم فاتورة) |
| المال | `NUMERIC(14,2)`؛ تكلفة الوحدة `NUMERIC(14,4)`؛ لا Float نهائيًا |
| الكميات | `INTEGER` (قطع) — D09 |
| الوقت | `timestamptz` بتوقيت UTC في القاعدة، والعرض بتوقيت `Africa/Cairo` |
| الحذف | لا حذف لأي بيانات مالية أو مخزنية: `status = ARCHIVED` أو مستند عكسي |
| الجداول غير القابلة للتعديل | `inventory_movements`، `journal_lines`، `financial_transactions`، `audit_logs` — Trigger يمنع UPDATE/DELETE |
| الأرصدة | `inventory_balances` = كاش للرصيد يُحدّث **فقط** مع حركة في نفس المعاملة؛ أرصدة الخزن والموردين تُشتق من الدفاتر |

## 2. المجموعات (73 جدولًا)

| المجموعة | الجداول |
|---|---|
| التنظيم والصلاحيات | branches, storage_locations, devices, users, roles, permissions, role_permissions, user_roles, user_permissions, user_branches, user_sessions, login_attempts |
| الأصناف | categories (نوع/فرعي), brands, products, product_variants, variant_attributes, product_barcodes, product_images, price_history |
| المخزون | batches, batch_balances, inventory_balances, inventory_movements, stock_reservations, stocktakes, stocktake_lines |
| العملاء والموردون | customers, customer_addresses, suppliers |
| المشتريات | purchase_invoices, purchase_items, purchase_receipts, purchase_returns |
| المبيعات | payment_methods, sales_invoices, sales_items, payments, returns, return_items |
| الشحن | shipping_companies, shipping_zones, shipping_rates, shipping_orders, shipping_order_items, order_status_history, shipping_settlements, shipping_settlement_lines |
| المالية | ledger_accounts (دليل الحسابات), financial_accounts (الخزن), financial_transactions, journal_entries, journal_lines, shifts, expense_categories, expenses |
| الموارد البشرية | employees, attendance, payroll_adjustments, payroll_runs, payroll_lines |
| المنصة | document_sequences, idempotency_keys, settings, notifications, notification_recipients, notification_rules, audit_logs, outbox_events, integration_events, sync_state, backup_logs, api_clients |

## 3. ERD — النواة (الأصناف، المخزون، البيع)

```mermaid
erDiagram
  CATEGORY ||--o{ PRODUCT : "نوع / فرعي"
  BRAND ||--o{ PRODUCT : ""
  PRODUCT ||--|{ PRODUCT_VARIANT : "متغير افتراضي واحد على الأقل"
  PRODUCT ||--o{ PRODUCT_IMAGE : ""
  PRODUCT_VARIANT ||--o{ VARIANT_ATTRIBUTE : "لون/درجة/نكهة/مقاس"
  PRODUCT_VARIANT ||--o{ PRODUCT_BARCODE : "UNIQUE value"
  PRODUCT_VARIANT ||--o{ BATCH : "تشغيلة + صلاحية"
  PRODUCT_VARIANT ||--o{ INVENTORY_BALANCE : "لكل موقع"
  STORAGE_LOCATION ||--o{ INVENTORY_BALANCE : ""
  PRODUCT_VARIANT ||--o{ INVENTORY_MOVEMENT : "دفتر"
  PRODUCT_VARIANT ||--o{ STOCK_RESERVATION : ""
  BRANCH ||--o{ STORAGE_LOCATION : ""
  BRANCH ||--o{ SALES_INVOICE : ""
  SALES_INVOICE ||--|{ SALES_ITEM : ""
  SALES_ITEM }o--|| PRODUCT_VARIANT : "unit_cost محفوظ"
  SALES_INVOICE ||--o{ PAYMENT : "دفع متعدد"
  PAYMENT }o--|| FINANCIAL_ACCOUNT : "الخزنة"
  SALES_INVOICE ||--o{ RETURN : ""
  RETURN ||--|{ RETURN_ITEM : ""
  RETURN_ITEM }o--|| SALES_ITEM : ""
  CUSTOMER ||--o{ SALES_INVOICE : ""
  SHIFT ||--o{ SALES_INVOICE : ""
  DEVICE ||--o{ SHIFT : ""
```

## 4. ERD — المالية والشحن

```mermaid
erDiagram
  LEDGER_ACCOUNT ||--o{ FINANCIAL_ACCOUNT : "كل خزنة = حساب أستاذ"
  LEDGER_ACCOUNT ||--o{ JOURNAL_LINE : ""
  JOURNAL_ENTRY ||--|{ JOURNAL_LINE : "مدين = دائن"
  FINANCIAL_ACCOUNT ||--o{ FINANCIAL_TRANSACTION : ""
  FINANCIAL_TRANSACTION }o--o| JOURNAL_ENTRY : ""
  EXPENSE_CATEGORY ||--o{ EXPENSE : ""
  EXPENSE }o--|| FINANCIAL_ACCOUNT : ""
  SUPPLIER ||--o{ PURCHASE_INVOICE : ""
  PURCHASE_INVOICE ||--|{ PURCHASE_ITEM : ""
  PURCHASE_INVOICE ||--o{ PURCHASE_RECEIPT : "استلام جزئي"
  SHIPPING_COMPANY ||--o{ SHIPPING_ORDER : ""
  SHIPPING_ORDER ||--|{ SHIPPING_ORDER_ITEM : ""
  SHIPPING_ORDER ||--o{ ORDER_STATUS_HISTORY : ""
  SHIPPING_ORDER |o--o| SALES_INVOICE : "عند التسليم"
  SHIPPING_COMPANY ||--o{ SHIPPING_SETTLEMENT : ""
  SHIPPING_SETTLEMENT ||--|{ SHIPPING_SETTLEMENT_LINE : ""
  EMPLOYEE |o--o| USER : "ربط اختياري"
  EMPLOYEE ||--o{ ATTENDANCE : ""
  PAYROLL_RUN ||--|{ PAYROLL_LINE : ""
```

## 5. قرارات تصميم أساسية

1. **كل صنف له متغير واحد على الأقل.** الصنف "بدون متغيرات" له متغير افتراضي (`seq = 0`, `isDefault`). المخزون والباركود والبيع يشير دائمًا إلى `variant_id` ⇒ مسار كود واحد، والتقارير على مستوى الصنف = تجميع متغيراته.
2. **جدول باركود واحد** (`product_barcodes.value UNIQUE`) يمنع تكرار أي باركود (داخلي/أصلي/إضافي) بين كل الأصناف والمتغيرات.
3. **كود الصنف** من `document_sequences('PRODUCT')` يبدأ من 1000 ويزيد فقط — لا يُعاد استخدام كود محذوف أو مؤرشف.
4. **الحجز**: `inventory_balances.reserved` + سجل في `stock_reservations`. المتاح للبيع = `onHand − reserved`. البيع في المحل لا يمكنه أخذ كمية محجوزة لأوردر.
5. **التكلفة**: `product_variants.avgCost` (WAC) تُحدَّث عند استلام المشتريات فقط، وتُنسخ في `sales_items.unitCost` و `inventory_movements.unitCost`.
6. **التصحيح** يكون بمستند جديد (مرتجع، إلغاء، قيد عكسي `journal_entries.reversesId`) ولا يُعدل المستند الأصلي.

## 6. قواعد القيود المحاسبية (Posting Rules) — للمراجعة (D12/D13)

| العملية | مدين | دائن |
|---|---|---|
| رصيد بداية صنف | المخزون | رأس المال / أرصدة افتتاحية |
| استلام مشتريات (آجل) | المخزون (بالتكلفة الصافية + المصاريف الإضافية) | الموردون |
| دفع لمورد | الموردون | الخزنة |
| مرتجع مشتريات | الموردون | المخزون |
| فاتورة بيع مباشر | الخزن (لكل طريقة دفع) + خصم مسموح به* | إيراد المبيعات |
| — تكلفة البيع (نفس القيد) | تكلفة البضاعة المباعة | المخزون |
| مرتجع بيع صالح | مردودات المبيعات | الخزنة |
| — عكس التكلفة | المخزون | تكلفة البضاعة المباعة |
| مرتجع بيع تالف/منتهي | مردودات المبيعات + خسائر تالف | الخزنة + (المخزون → يُنقل لموقع التالف بقيمة صفر صالحة) |
| أوردر: "تم الشحن" | بضاعة لدى شركات الشحن | المخزون |
| أوردر: "تم التسليم" (COD) | مستحقات شركة الشحن | إيراد المبيعات + إيراد الشحن |
| — تكلفة الأوردر | تكلفة البضاعة المباعة | بضاعة لدى شركات الشحن |
| تسوية شركة شحن | الخزنة/البنك + مصروف رسوم الشحن والعمولات | مستحقات شركة الشحن |
| مصروف | حساب المصروف حسب التصنيف | الخزنة |
| تحويل بين خزن | الخزنة المستلمة | الخزنة المحولة — **لا يمس الإيرادات أو المصروفات** |
| عجز وردية | فروق ورديات (مصروف) | خزنة الكاشير |
| زيادة وردية | خزنة الكاشير | فروق ورديات (إيراد) |
| فرق جرد بالعجز | خسائر جرد | المخزون |
| فرق جرد بالزيادة | المخزون | أرباح جرد |
| مرتبات (استحقاق) | مصروف المرتبات | مرتبات مستحقة |
| صرف المرتبات | مرتبات مستحقة | الخزنة |
| سلفة موظف | سلف الموظفين (أصل) | الخزنة — وتُخصم من المرتب لاحقًا |

\* الخصم: الإيراد يُسجل **صافيًا بعد الخصم** افتراضيًا، مع حفظ الخصم في الفاتورة للتقارير. (بديل: إجمالي الإيراد + حساب "خصم مسموح به" مدين — يُختار عند المراجعة.)

## 7. الفهارس الأساسية
- `product_barcodes(value)` UNIQUE — مسح الباركود.
- `products` GIN trigram على الاسم العربي والإنجليزي — البحث الجزئي.
- `sales_invoices(branchId, postedAt)`، `(salespersonId, postedAt)`، `(customerPhone)` — التقارير والبحث.
- `inventory_movements(variantId, createdAt)`، `(refType, refId)` — سجل الحركة والربط بالمستند.
- `outbox_events` جزئي على المعلق — عامل المزامنة.
- `batches(expiryDate)` جزئي — تنبيهات الصلاحية و FEFO.
