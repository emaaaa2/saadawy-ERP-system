# SAADAWY ERP — عقود الـ API (API Contracts)

> الحالة: **مسودة للمراجعة**. بعد التنفيذ يُولَّد توثيق OpenAPI تلقائيًا ويُعرض على `/api/docs`.

## 1. قواعد عامة

| البند | القاعدة |
|---|---|
| المسار | `/api/v1/...` (داخلي)، `/api/public/v1/...` (للموقع) |
| المصادقة الداخلية | Cookie جلسة `HttpOnly` + Header `X-CSRF-Token` لكل طلب كتابة |
| مصادقة الموقع | `Authorization: Bearer <api-key>` بنطاقات (scopes) + توقيع HMAC للـ Webhooks |
| Idempotency | Header `Idempotency-Key: <uuid>` **إلزامي** لكل `POST` ينشئ مستندًا ماليًا أو مخزنيًا |
| الترقيم | `?cursor=…&limit=50` (Keyset) أو `?page=&pageSize=` للجداول |
| الفلاتر | `?filter[brandId]=…&filter[status]=ACTIVE&sort=-createdAt&q=…` |
| المال | يُرسل كنص عشري `"125.50"` (لا أرقام Float في JSON) |
| التواريخ | ISO-8601 بتوقيت UTC |
| التحكم بالتزامن | الكيانات القابلة للتعديل تُرجع `version`؛ التعديل يرسل `If-Match: <version>` ⇒ `409` عند التعارض |

### شكل الخطأ الموحد
```json
{ "error": { "code": "INSUFFICIENT_STOCK", "message": "الكمية المتاحة 2 فقط", "details": { "variantId": "…", "available": 2 } }, "requestId": "…" }
```
رموز رئيسية: `VALIDATION_FAILED` 422، `UNAUTHENTICATED` 401، `FORBIDDEN` 403، `NOT_FOUND` 404، `CONFLICT`/`VERSION_MISMATCH` 409، `INSUFFICIENT_STOCK` 409، `DISCOUNT_APPROVAL_REQUIRED` 403، `IDEMPOTENCY_KEY_REUSED` 422، `RATE_LIMITED` 429.

## 2. الوحدات والمسارات الرئيسية

### المصادقة والمستخدمون
| Method | Path | الصلاحية |
|---|---|---|
| POST | `/auth/login` · `/auth/logout` · `/auth/change-password` | — |
| GET | `/auth/me` (المستخدم، صلاحياته، فروعه، الجهاز) | — |
| GET/POST/PATCH | `/users`, `/users/:id` | `users.manage` |
| GET/DELETE | `/users/:id/sessions`, `/sessions/:id` (إلغاء جلسة) | `users.manage` |
| GET/POST/PATCH | `/roles`, `/roles/:id/permissions` | `users.manage` |
| POST | `/auth/approve-override` (موافقة مشرف على خصم/عملية) → رمز موافقة صالح لعملية واحدة | حسب العملية — **المرحلة 10** |
| GET / POST | `/setup/status` · `/setup` (أول تشغيل فقط، ثم `409 SETUP_DONE`) | عام |
| POST | `/users/:id/reset-password` · `/users/:id/unlock` | `users.manage` |
| GET | `/users/:id/login-attempts` | `users.manage` |
| GET | `/sessions/mine` · DELETE `/sessions/:id` (جلستك، أو أي جلسة مع `users.manage`) | — |
| GET | `/permissions` · `/branches` | `users.manage` |
| GET | `/audit-logs?action=&entityType=&userId=&from=&to=&page=` · `/audit-logs/verify` | `audit.view` |

> ✅ **منفذ في المرحلة 7** ومغطى باختبارات E2E: كل مسارات هذا القسم عدا `approve-override`.
> رموز أخطاء إضافية: `INVALID_CREDENTIALS` 401، `ACCOUNT_LOCKED` 429 (مع `details.lockedUntil`)، `ACCOUNT_DISABLED` 403، `CSRF_INVALID` 403، `PASSWORD_CHANGE_REQUIRED` 403، `USERNAME_TAKEN` 409، `ROLE_IN_USE` 409، `BRANCH_FORBIDDEN` 403.

### الأصناف والباركود
| Method | Path | ملاحظات |
|---|---|---|
| GET | `/products?q=&filter[...]` | بحث بالاسم/الكود/أي باركود؛ `costPrice` و `profit` تُحذف بدون `products.view_cost` |
| GET | `/products/lookup?barcode=…` | مسح باركود ⇒ `{product, variant, available}` — المسار الأسرع |
| POST | `/products` | ينشئ الصنف + المتغيرات + الباركودات + رصيد البداية في معاملة واحدة |
| PATCH | `/products/:id` | `If-Match`؛ تغيير السعر يكتب `price_history` و `audit_logs` |
| POST | `/products/bulk-update` | تعديل جماعي للأسعار/النوع/البراند |
| POST | `/products/import/preview` → `/products/import/commit` | Excel/CSV مع تقرير أخطاء لكل صف |
| GET | `/products/export?format=xlsx\|csv` | |
| GET | `/products/:id/movements` · `/products/:id/price-history` | |
| POST | `/products/:id/archive` | لا حذف |
| CRUD | `/categories`, `/brands` | إنشاء سريع من شاشة الصنف |
| POST | `/barcodes/print-jobs` → PDF/HTML بقياسات الاستيكر | |

### المخزون والجرد
| Method | Path |
|---|---|
| GET | `/inventory/balances?locationId=&filter[lowStock]=true` |
| GET | `/inventory/movements` |
| POST | `/inventory/adjustments` (تالف/فاقد/تسوية — سبب إلزامي) |
| GET | `/inventory/expiry?withinDays=60` |
| POST | `/stocktakes` · `POST /stocktakes/:id/counts` (مسح) · `POST /stocktakes/:id/submit` · `POST /stocktakes/:id/approve` |

### المشتريات والموردون
| Method | Path |
|---|---|
| CRUD | `/suppliers`, `GET /suppliers/:id/statement` |
| POST | `/purchases` · `POST /purchases/:id/receive` (جزئي) · `POST /purchases/:id/returns` |
| POST | `/suppliers/:id/payments` |

### نقطة البيع والفواتير
| Method | Path | ملاحظات |
|---|---|---|
| POST | `/pos/invoices` | **ينشئ ويعتمد** في معاملة واحدة؛ `Idempotency-Key` إلزامي |
| POST | `/pos/held` · `GET /pos/held` · `DELETE /pos/held/:id` | الفواتير المعلقة (لا تخصم المخزون) |
| GET | `/invoices?q=&filter[...]` · `/invoices/:id` · `/invoices/:id/print` | |
| POST | `/invoices/:id/cancel` | صلاحية + سبب؛ ينشئ قيودًا عكسية |
| POST | `/returns` | كلي/جزئي/استبدال |
| POST | `/shifts/open` · `/shifts/:id/close` · `/shifts/:id/approve` | |

#### مثال: اعتماد فاتورة
```http
POST /api/v1/pos/invoices
Idempotency-Key: 0193a1c2-…
X-CSRF-Token: …
```
```json
{
  "shiftId": "…",
  "salespersonId": "…",
  "customer": { "id": null, "name": "منى", "phone": "01012345678" },
  "channel": "POS",
  "lines": [
    { "variantId": "…", "quantity": 2, "unitPrice": "150.00", "discount": { "type": "PERCENT", "value": "10" } }
  ],
  "invoiceDiscount": { "type": "AMOUNT", "value": "20.00" },
  "payments": [
    { "methodId": "cash", "amount": "200.00" },
    { "methodId": "instapay", "amount": "50.00", "reference": "IP-778812" }
  ],
  "approvalToken": null,
  "notes": null
}
```
**201**
```json
{ "id": "…", "number": "INV-01-000245", "grandTotal": "250.00", "paidTotal": "250.00", "changeDue": "0.00", "printUrl": "/api/v1/invoices/…/print" }
```
إعادة نفس الطلب بنفس المفتاح ⇒ نفس الاستجابة بدون فاتورة جديدة. نفس المفتاح بجسم مختلف ⇒ `422 IDEMPOTENCY_KEY_REUSED`.

### العملاء والشحن
| Method | Path |
|---|---|
| CRUD | `/customers` (البحث بالهاتف بعد التوحيد)، `/customers/:id/history` |
| CRUD | `/orders`, `POST /orders/:id/status` (انتقالات مسموحة فقط)، `POST /orders/:id/collection` |
| CRUD | `/shipping/companies`, `/shipping/zones`, `/shipping/rates` |
| POST | `/shipping/settlements` |
| GET | `/integration/conflicts` · `POST /integration/conflicts/:id/resolve` |

### المالية والمصروفات
| Method | Path |
|---|---|
| CRUD | `/financial-accounts`, `GET /financial-accounts/:id/statement` |
| POST | `/financial-accounts/transfers` · `/deposits` · `/withdrawals` |
| CRUD | `/expenses`, `POST /expenses/:id/approve` |
| GET | `/ledger/accounts`, `/ledger/entries`, `/ledger/trial-balance` |

### الموارد البشرية
`/employees`, `/attendance` (+ `/attendance/import`), `/payroll/adjustments`, `/payroll/runs` (+ `approve`, `pay`), `/payroll/lines/:id/payslip`.

### التقارير، الإعدادات، النظام
| Method | Path |
|---|---|
| GET | `/dashboard?from=&to=&branchId=` |
| GET | `/reports/:reportKey?…` + `&format=xlsx\|csv\|pdf` |
| GET/PUT | `/settings/:section` |
| GET | `/system/status` (LAN، الإنترنت، المعلق، آخر مزامنة، آخر نسخة) |
| GET/POST | `/sync/outbox?status=FAILED`, `POST /sync/outbox/:id/retry` |
| GET/POST | `/backups`, `POST /backups/run`, `POST /backups/:id/verify`, `POST /backups/:id/restore` (Super Admin + تأكيد مزدوج) |
| GET | `/audit-logs` |
| GET/PATCH | `/notifications`, `/notifications/:id/read` |

## 3. WebSocket (`/ws`)
قنوات حسب الفرع والصلاحية: `stock.changed`، `order.created`، `order.status_changed`، `notification.created`، `sync.status`، `shift.updated`.

## 4. API الموقع (`/api/public/v1`) — مختصر
| Method | Path | Scope |
|---|---|---|
| GET | `/catalog/products?updatedSince=` | `catalog:read` |
| GET | `/catalog/stock?variantIds=` | `stock:read` |
| POST | `/orders` (Idempotency بـ `externalOrderId`) | `orders:write` |
| GET | `/orders/:externalOrderId/status` | `orders:read` |
| Webhooks صادرة | `product.upserted`, `product.unpublished`, `stock.changed`, `order.status_changed` بتوقيع `X-Saadawy-Signature: sha256=…` | — |

التفاصيل والـ Adapter الخاص بـ Supabase في `WEBSITE_INTEGRATION.md` (يُكتب في المرحلة 16).

## 5. المنفذ في المرحلة 8 (الأصناف والمخزون) ✅

| Method | Path | الصلاحية | ملاحظات |
|---|---|---|---|
| GET | `/products?q=&categoryId=&brandId=&status=&published=&stock=OUT\|LOW\|OK&expiry=EXPIRED\|SOON\|OK&attribute=&flag=NO_BARCODE\|NO_COST\|NO_IMAGE\|VARIANTS&sort=code\|-code\|name\|stock\|-stock\|price\|-price\|-updated&page=&pageSize=` | `products.view` | `q` يطابق الاسم أو الكود أو أي باركود. `flag=NO_COST` بيتجاهل من غير `products.view_cost` |
| GET | `/products/lookup?barcode=` | `products.view` | يرجع `{product, variant}` |
| GET / POST / PATCH | `/products`, `/products/:id` | view / create / update | PATCH يتطلب `version`؛ تغيير السعر يتطلب `products.change_price` |
| POST | `/products/bulk-update` | `products.update` | أسعار بنسبة/مبلغ/ثابت + نوع/براند/حالة/نشر |
| POST | `/products/:id/archive` · `/restore` · `/variants` | `products.update` | |
| PATCH | `/variants/:id` · POST `/variants/:id/barcodes` · `/variants/:id/image` · DELETE `/barcodes/:id` | `products.update` | الباركود الداخلي لا يُحذف |
| GET | `/products/:id/movements` · `/products/:id/price-history` | `inventory.view` / `products.view` | التكلفة تُحذف بدون `products.view_cost` |
| POST / DELETE | `/products/:id/images` (multipart `file`) · `/product-images/:id/primary` · `/product-images/:id` | `products.update` | JPG/PNG/WEBP ≤ 5MB بفحص المحتوى |
| GET | `/files/products/<id>/<file>` | أي مستخدم مسجل | |
| CRUD | `/categories`, `/brands` (+ `/:id/archive`) | view / create / update | نوع فرعي بمستوى واحد |
| GET | `/products-io/template` · `/products-io/export?format=xlsx\|csv` | `products.import_export` (+ `data.export`) | |
| POST | `/products-io/preview` · `/products-io/commit` (multipart `file`) | `products.import_export` + `products.create` | كامل أو لا شيء؛ `422 IMPORT_INVALID` مع `details.issues` |
| GET | `/inventory/summary` · `/inventory/locations` · `/inventory/expiry?withinDays=` | `inventory.view` | `costValue = null` بدون `products.view_cost` |
| POST / GET | `/inventory/adjustments` · `/inventory/adjustments/:id` | `inventory.manage` / `inventory.view` | `type`: DAMAGE \| LOSS \| EXPIRED \| ADJUSTMENT، `reason` إلزامي |
| GET / POST | `/stocktakes`, `/stocktakes/:id`, `/stocktakes/:id/counts` (`{barcode}` أو `{variantId, mode: SET, quantity}`), `/submit`, `/reopen` | `stocktake.count` | |
| POST | `/stocktakes/:id/approve` (`{uncountedAsZero}`) · `/cancel` | `stocktake.approve` | |
| GET / PUT | `/settings/:key` (`printing.barcodeLabel`, `product.expiryWarningDays`, `product.websiteReserveQty`) | قراءة لأي مستخدم / `settings.manage` | |

## 6. المنفذ في المرحلة 9 (الموردون والمشتريات) ✅

| Method | Path | الصلاحية | ملاحظات |
|---|---|---|---|
| GET | `/suppliers?q=&status=` · `/suppliers/:id` | `purchases.manage` | يتضمن `balance` (من الدفتر) و`overdueAmount` |
| POST / PATCH | `/suppliers` · `/suppliers/:id` | `suppliers.manage` | `openingBalance` عند الإنشاء فقط |
| GET | `/suppliers/:id/statement?from=&to=` · `/suppliers/:id/payments` | `suppliers.manage` | رصيد جارٍ |
| POST | `/suppliers/:id/payments` `{accountId, amount, purchaseId?, reference?, notes?}` | `suppliers.manage` | `INSUFFICIENT_FUNDS` · `OVERPAYMENT` |
| GET | `/purchases?q=&supplierId=&status=&due=OVERDUE\|UNPAID&from=&to=&page=` · `/purchases/:id` | `purchases.manage` | `payableNow` و`remaining` محسوبة |
| POST / PATCH | `/purchases` · `/purchases/:id` (مسودة فقط + `version`) | `purchases.manage` | `items[]: {variantId, quantity, unitCost, discount, batchNumber, expiryDate}` + `invoiceDiscount` + `extraCosts` |
| POST | `/purchases/:id/confirm` · `/purchases/:id/cancel` | `purchases.manage` | |
| POST | `/purchases/:id/receive` `{lines?: [{itemId, quantity, batchNumber?, expiryDate?}]}` | `purchases.manage` + `inventory.view` | بدون `lines` = استلام كل المتبقي؛ `OVER_RECEIPT` · `BATCH_REQUIRED` |
| POST | `/purchases/:id/returns` `{lines: [{itemId, quantity}], reason}` | `purchases.manage` | `OVER_RETURN` |
| POST | `/purchases/:id/payments` | `purchases.manage` | دفعة مطبقة على الفاتورة |
| GET | `/financial-accounts` | أي مستخدم | الرصيد يظهر فقط لأدوار المالية/المشتريات |
| POST | `/financial-accounts/:id/deposits` `{amount, description}` | `finance.accounts.manage` | إيداع رأس مال / رصيد افتتاحي |

## 7. المنفذ في المرحلة 10 (نقطة البيع) ✅

كل طلبات الكاشير ترسل `X-Device-Id` (الجهاز المربوط بالمتصفح). البيع والمرتجع يرسلان أيضًا `Idempotency-Key` (UUID)؛ إعادة نفس المفتاح ترجع نفس المستند (`200`) ولا تنشئ جديدًا.

| Method | Path | الصلاحية | ملاحظات |
|---|---|---|---|
| GET / POST / PATCH | `/devices` · `/devices/:id` | قراءة لأي مستخدم / `settings.manage` | الجهاز الجديد يُنشأ له خزنة |
| GET | `/shifts/current` · `/shifts?status=OPEN\|CLOSED\|PENDING_APPROVAL` · `/shifts/:id` | `shifts.manage` | ملخص حي |
| POST | `/shifts/open` `{countedCash}` · `/shifts/:id/close` `{countedCash, notes?}` | `shifts.manage` | `SHIFT_OPEN` 409 |
| POST | `/shifts/:id/approve` | `shifts.approve` | |
| GET | `/pos/payment-methods` | أي مستخدم | |
| POST | `/pos/invoices` `{lines[{variantId, quantity, discount?}], invoiceDiscount?, customer?{id\|name,phone}, payments[{methodId, amount, reference?}], approvalToken?, heldInvoiceId?, notes?}` | `sales.invoice.create` | `DEVICE_REQUIRED`/`SHIFT_REQUIRED` 428 · `INSUFFICIENT_STOCK` · `UNDERPAID` · `OVERPAID_NONCASH` · `DISCOUNT_APPROVAL_REQUIRED` 403 |
| POST / GET / DELETE | `/pos/held` · `/pos/held/:id` | `sales.invoice.create` | لا يمس المخزون |
| POST | `/auth/approve-override` `{username, password, permission}` | مستخدم مسجل (الكاشير) | رمز صالح دقيقتين لصلاحية واحدة |
| GET | `/invoices?q=&status=&from=&to=&deviceId=&shiftId=&userId=&methodId=&channel=` · `/invoices/:id` | `sales.invoice.view` | التكلفة والربح لأصحاب الصلاحية فقط |
| POST | `/invoices/:id/printed` | `sales.invoice.view` | إعادة الطباعة تُسجل |
| POST | `/invoices/:id/cancel` `{reason, refundMethodId?, approvalToken?}` | `sales.invoice.cancel` أو موافقة | مرتجع كامل + حالة ملغاة |
| POST | `/returns` `{invoiceId, lines[{salesItemId, quantity, condition}], reason, refundMethodId?, exchange?{lines, payments}, approvalToken?}` | `sales.return.create` أو موافقة | `OVER_RETURN` 409 · `INSUFFICIENT_FUNDS` |
| POST | `/returns/without-invoice` `{lines[{variantId, quantity, condition}], reason, customerName?, customerPhone?, refundMethodId?, voucherExpiresAt?, approvalToken}` | موافقة مشرف دايمًا | `RETURN_APPROVAL_REQUIRED` 403 · `NO_COST` 409 |
| GET | `/returns/by-item?code=` | `sales.invoice.view` | الصنف والفواتير اللي ينفع يترجع منها |
| GET | `/customers/search?q=` · POST `/customers/quick` | `sales.invoice.create` / `customers.manage` | |

## 8. المنفذ في المرحلة 11 (الخزن والحسابات والمصروفات) ✅

| Method | Path | الصلاحية | ملاحظات |
|---|---|---|---|
| GET / POST | `/treasury/accounts` `{name, type, branchId?}` | `finance.accounts.manage` | الحساب الجديد يُنشأ له حساب دفتر 1101+ |
| PATCH | `/treasury/accounts/:id` `{name?, status?}` | `finance.accounts.manage` | لا إيقاف لحساب عليه رصيد أو مربوط أو الخزنة الرئيسية (409) |
| GET | `/treasury/accounts/:id/statement?from=&to=` | `finance.accounts.manage` | رصيد أول المدة، الوارد، المنصرف |
| POST | `/treasury/vouchers` `{type:'TRANSFER', fromAccountId, toAccountId, amount, description}` · `{type:'DEPOSIT', toAccountId, purpose:'CAPITAL'\|'OTHER_INCOME', …}` · `{type:'WITHDRAWAL', fromAccountId, purpose:'OWNER_DRAWINGS', …}` | `finance.accounts.manage` | `INSUFFICIENT_FUNDS` 409 |
| GET | `/treasury/vouchers?type=&from=&to=` | `finance.accounts.manage` | |
| GET / POST / PATCH | `/expense-categories` · `/expense-categories/:id` | قراءة `finance.expenses.create` / تعديل `finance.expenses.approve` | |
| GET | `/expenses?approval=&categoryId=&accountId=&from=&to=&q=` · `/expenses/:id` | `finance.expenses.create` | مع الإجماليات؛ غير المعتمِد يرى مصروفاته فقط |
| POST | `/expenses` `{categoryId, accountId, amount, expenseDate, description, approveNow?}` | `finance.expenses.create` | |
| POST | `/expenses/:id/approve` · `/expenses/:id/reject` `{reason}` | `finance.expenses.approve` | الاعتماد يصرف من الخزنة ويعمل القيد |
| POST | `/expenses/:id/attachment` (multipart `file`) | `finance.expenses.create` | JPG/PNG/WEBP/PDF |
| GET / POST | `/ledger/accounts` · `{parentId, nameAr}` | `finance.ledger.view` / `finance.accounts.manage` | `PROTECTED_ACCOUNT` 409 |
| GET | `/ledger/entries?accountId=&refType=&from=&to=` | `finance.ledger.view` | |
| POST | `/ledger/entries` `{date, memo, lines[{ledgerAccountId, debit, credit, supplierId?}]}` | `finance.accounts.manage` + `finance.ledger.view` | `UNBALANCED_ENTRY` · `PROTECTED_ACCOUNT` · `GROUP_ACCOUNT` 422 |
| POST | `/ledger/entries/:id/reverse` `{reason}` | `finance.accounts.manage` + `finance.ledger.view` | يدوي فقط، مرة واحدة: `NOT_MANUAL` · `ALREADY_REVERSED` 409 |
| GET | `/ledger/trial-balance?from=&to=` | `finance.ledger.view` | |
| GET | `/ledger/income-statement?from=&to=` | `finance.ledger.view` + `reports.view_profit` | |

`POST /financial-accounts/:id/deposits` (المرحلة 9) أُزيل؛ استخدم السندات.

## 9. المنفذ في المرحلة 12 (العملاء والشحن) ✅

| Method | Path | الصلاحية | ملاحظات |
|---|---|---|---|
| GET / POST | `/customers?q=&status=` · `/customers` `{name, phone, phone2?, email?, notes?}` | `customers.manage` | `PHONE_TAKEN` 409 |
| GET / PATCH | `/customers/:id` | `customers.manage` | التفاصيل مع الفواتير والأوردرات والإحصاءات |
| POST / PATCH / DELETE | `/customers/:id/addresses` · `/customer-addresses/:id` | `customers.manage` | عنوان افتراضي واحد |
| GET / POST | `/orders?status=&collectionStatus=&source=&shippingCompanyId=&q=&from=&to=` · `/orders` | `shipping.manage` | القائمة ترجع `counts` لكل حالة · `ORDER_EXISTS` 409 · `DISCOUNT_APPROVAL_REQUIRED` 403 |
| GET / PATCH | `/orders/:id` (PATCH مع `version`) | `shipping.manage` | التعديل قبل الشحن فقط |
| POST | `/orders/:id/confirm` | `shipping.manage` | يحجز · `INSUFFICIENT_STOCK` 409 |
| POST | `/orders/:id/status` `{status: PREPARING\|READY_TO_SHIP\|OUT_FOR_DELIVERY}` | `shipping.manage` | `ORDER_STATE` 409 |
| POST | `/orders/:id/ship` `{shippingCompanyId, trackingNumber?, shippingCost?}` | `shipping.manage` | خصم المخزون → 1210 |
| POST | `/orders/:id/deliver` `{items?[{itemId, quantity}]}` | `shipping.manage` | فاتورة SHIPPING · COD → 1310 · `PREPAID_EXCEEDS` 409 |
| POST | `/orders/:id/reject` · `/orders/:id/return` · `/orders/:id/cancel` `{reason}` | `shipping.manage` | `NOTHING_TO_RETURN` · `DEPOSIT_NOT_REFUNDED` 409 |
| POST | `/orders/:id/payments` `{methodId, amount, reference?}` | `shipping.manage` | عربون → 2400 · `OVERPAID` 409 |
| POST | `/orders/:id/refunds` `{methodId, amount}` | `shipping.manage` + `sales.return.create` | `OVER_REFUND` 409 |
| GET / POST / PATCH | `/shipping/companies` · `/shipping/companies/:id` | `shipping.manage` | مع المستحق والأوردرات مع الشركة |
| GET / PUT | `/shipping/zones` · `{governorate, customerFee, carrierCost}` | `shipping.manage` / + `settings.manage` | |
| GET | `/shipping/settlements/pending?companyId=` · `/shipping/settlements` · `/shipping/settlements/:id` | `shipping.manage` | |
| POST | `/shipping/settlements` `{companyId, settlementDate, accountId, lines[{orderId, collected, fee}]}` | `shipping.manage` + `finance.accounts.manage` | `COLLECTED_MISMATCH` · `ALREADY_SETTLED` 409 |


## 10. المنفذ في المرحلة 13 (الموظفون والمرتبات) ✅

| Method | Path | الصلاحية | ملاحظات |
|---|---|---|---|
| GET / POST | `/employees?q=&branchId=&status=(CURRENT\|ACTIVE\|…)` · `/employees` | `hr.employees.manage` | `baseSalary` = null لمن ليس لديه `hr.payroll.manage`، وبدونها لا تتغير شروط الأجر |
| GET / PATCH | `/employees/:id` | `hr.employees.manage` | |
| GET | `/attendance?date=&branchId=` · `/attendance?employeeId=&month=YYYY-MM` | `hr.employees.manage` | يوم الفرع كاملًا / شهر الموظف مع `summary` |
| PUT | `/attendance` `{employeeId, workDate, status, checkIn?, checkOut?, lateMinutes?, overtimeMinutes?, note?}` | `hr.employees.manage` | التأخير/الإضافي تلقائي لو فارغ · `PAYROLL_CLOSED` 409 |
| DELETE | `/attendance/:id` | `hr.employees.manage` | `PAYROLL_CLOSED` 409 |
| POST | `/attendance/import[?commit=1]` (multipart `file`: xlsx/csv) | `hr.employees.manage` | `{rows, valid, saved, issues[{row, message}]}` — كله أو لا شيء |
| GET / POST | `/payroll/adjustments?employeeId=&month=&branchId=` · `{employeeId, type, amount, effectiveMonth, reason, accountId?}` | `hr.payroll.manage` (+ `finance.accounts.manage` للسلفة) | السلفة تحتاج `accountId` · `PAYROLL_CLOSED` 409 |
| DELETE | `/payroll/adjustments/:id` | `hr.payroll.manage` | السلفة تُرد للخزنة |
| GET / POST | `/payroll/runs?branchId=&year=` · `/payroll/runs` `{month, branchId}` | `hr.payroll.manage` | `RUN_EXISTS` 409 |
| GET / DELETE | `/payroll/runs/:id` | `hr.payroll.manage` | `stale` = تغير شيء بعد الحساب · الحذف للمسودة فقط |
| POST | `/payroll/runs/:id/recompute` · `/payroll/runs/:id/approve` | `hr.payroll.manage` | `RUN_STALE` · `NEGATIVE_NET` · `RUN_STATE` 409 |
| POST | `/payroll/runs/:id/pay` `{accountId, lineIds?}` | `hr.payroll.manage` + `finance.accounts.manage` | `LINE_PAID` · `NOTHING_TO_PAY` · `INSUFFICIENT_FUNDS` 409 |
| GET | `/payroll/lines/:id/payslip` | `hr.payroll.manage` | |
| GET / PUT | `/settings/payroll.rules` | قراءة لأي مستخدم / `settings.manage` | |


## 11. المنفذ في المرحلة 14 (التقارير ولوحة المؤشرات) ✅

| Method | Path | الصلاحية | ملاحظات |
|---|---|---|---|
| GET | `/dashboard?from=&to=&branchId=` | أي مستخدم مسجل | كل جزء يظهر حسب صلاحيته · `sales.previous` = الفترة السابقة بنفس الطول |
| GET | `/reports` | `reports.view` | التقارير المسموحة للمستخدم `[{key, group, ar, en, filters}]` |
| GET | `/reports/:key?from=&to=&branchId=&days=&limit=` | `reports.view` + صلاحية التقرير | `{columns, rows, totals, chart}` · الصفوف فيها `_link` للتفاصيل · أعمدة `profit` تُحذف بدون `reports.view_profit` |
| GET | `/reports/:key?…&format=xlsx\|csv&locale=ar\|en` | + `data.export` | ملف |

التواريخ أيام بتوقيت القاهرة (`YYYY-MM-DD`). الافتراضي من أول الشهر لليوم، وأقصى فترة 3 سنوات (`VALIDATION_FAILED` 422 لو الفترة معكوسة).

## 12. المنفذ في المرحلة 15 (الإعدادات والإشعارات) ✅

| Method | Path | الصلاحية | ملاحظات |
|---|---|---|---|
| GET | `/settings` | `settings.manage` | `{values: {key: value}, branches}` |
| GET | `/settings/:key` | أي مستخدم مسجل | `{key, value}` (الافتراضي لو مش محفوظ) |
| PUT | `/settings/:key` | `settings.manage` | `{value}` · تحقق كامل (422) · سجل عمليات |
| PATCH | `/settings/branches/:id` | `settings.manage` | `{nameAr, nameEn?, address?, phone?}` |
| GET | `/notifications?status=open\|unread\|all&type=&limit=&before=` | أي مستخدم مسجل | إشعاراتي فقط `{items, unread}` · الترتيب بآخر حدوث · `before` للصفحة التالية |
| GET | `/notifications/unread-count` | أي مستخدم مسجل | `{unread}` (غير المقروء وغير المقفول) |
| POST | `/notifications/:id/read` · `/notifications/read-all` | أي مستخدم مسجل | 200 `{ok, unread}` |
| POST | `/notifications/scan` | `settings.manage` | فحص فوري `{raised, resolved, skipped}` (`skipped` لو فيه فحص شغال) |
| GET | `/notification-rules` | `settings.manage` | الأنواع الـ 14 بوصفها وصلاحيتها وقاعدتها الحالية |
| PUT | `/notification-rules/:type` | `settings.manage` | `{enabled, roleKeys, userIds, config}` · الإيقاف يقفل المفتوح |

مفاتيح الإعدادات: `general.company`، `pos.rules`، `product.expiryWarningDays`، `product.websiteReserveQty`، `printing.receipt`، `printing.barcodeLabel`، `payroll.rules`، `shipping.rules`، `system.security`.

الإشعار: `dedupeKey = <TYPE>:<الموضوع>` فريد · `occurrences` عدد المرات · `resolvedAt` لما المشكلة تتحل. رموز أخطاء جديدة: `RETURN_WINDOW_EXPIRED` 403 (`details.age`، `details.returnWindowDays`) — يتحل بموافقة مشرف `sales.return.create`.

## 13. المنفذ في المرحلة 16 (المزامنة مع الموقع) ✅

كل المسارات تحتاج `sync.manage`.

| Method | Path | ملاحظات |
|---|---|---|
| GET | `/sync/status` | `{configured, adapter, switches, active, online, lastSuccessAt, lastAttemptAt, lastError, ordersSince, queue: {pending, retrying, dead, sent, oldestPendingAt}, conflicts}` |
| POST | `/sync/run` | دورة فورية · `{online, pulled: {received, imported, conflicts}, pushed: {claimed, sent, failed}}` أو `{skipped: 'DISABLED'}` · `SYNC_NOT_CONFIGURED` 409 |
| POST | `/sync/full` | يضيف كل الأصناف المنشورة للطابور `{queued}` |
| GET | `/sync/events?status=&limit=` | الطابور (الافتراضي: كل اللي لسه ما اتبعتش) |
| POST | `/sync/events/:id/retry` · `/sync/events/retry-dead` | للأحداث `FAILED` أو `DEAD` (`EVENT_STATE` 409 لغير كده) |
| GET | `/sync/conflicts` | `{orders: [أوردرات CONFLICT], events: [أوردرات موقع ما اتسجلتش]}` |
| POST | `/sync/inbound/:id/reprocess` · `/sync/inbound/:id/ignore` | للأوردرات اللي ما اتسجلتش |

- **الأحداث الصادرة:** `stock.changed` و`product.changed` و`order.status_changed`. بتتكتب من triggers، وفيه تحديث واحد بس `PENDING` لكل `coalesceKey`. الحالات: `PENDING` ← `PROCESSING` ← `SENT`، أو `FAILED` (وبيتعاد بعد مدة بتتضاعف من 10 ثواني لحد 15 دقيقة)، أو `DEAD` بعد 8 محاولات.
- **محوّل Supabase:**
  - `PATCH products?sku=eq.<code>&has_variants=eq.false {stock}` و`PATCH product_variants?id=eq.<websiteVariantId> {stock}`.
  - `PATCH products?sku=eq.<code> {price}`.
  - `GET orders?status=in.(pending,confirmed)&created_at=gte.…`.
  - `PATCH orders?order_number=eq.… {status}`.
- **الإعداد:** `sync.website = {enabled, pushStock, pushPrices, pullOrders, pushOrderStatus}`. البيئة: `WEBSITE_SUPABASE_URL`، و`WEBSITE_SUPABASE_SERVICE_ROLE_KEY`، و`WEBSITE_ADAPTER=supabase|fake` (`fake` للتجربة بس ومرفوض في التشغيل الفعلي).

## 20. تقارير إضافية (2026-12-09)
| المفتاح | الفلاتر | ملاحظات |
|---|---|---|
| `sales.periodCompare` | range، branch | صف لكل فرع: الفترة دي جنب الفترة اللي قبلها بنفس الطول، و`salesChange`/`profitChange` نسبة مئوية (`null` لو الفترة السابقة صفر) |
| `sales.byWeekday` | range، branch | من السبت للجمعة، و`perDay` = المبيعات ÷ أيام البيع الفعلية |
| `customers.inactive` | branch، days (60)، limit | محتاج `customers.manage` |
| `purchasing.bySupplier` | range، branch | الفواتير بتاريخ الشراء، من غير المسودات والملغية |
| `suppliers.aging` | — | الحالة النهارده. الرصيد من حساب 2100، والأقدم بيتسدد الأول |

## 19. الموارد البشرية: الإجازة السنوية وتقارير الموظفين (2026-12-09)
| Method | Path | ملاحظات |
|---|---|---|
| PUT | `/attendance` | `status` بقى يقبل `ANNUAL_LEAVE` كمان. لو رصيد السنة خلص: `LEAVE_BALANCE` 409، والتفاصيل `{entitlement, taken, remaining, employeeId}` |
| GET | `/employees/:id/leave?year=` | `hr.employees.manage`: الرد `{year, entitlement, taken, remaining}`. لو السنة مش متحددة، بتبقى السنة الحالية |
| POST / PATCH | `/employees` | `annualLeaveDays` من 0 لـ 60، أو `null` عشان ياخد الافتراضي. محتاجة صلاحية المرتبات زي باقي بيانات الأجر |
| PUT | `/settings/payroll.rules` | `annualLeaveDays` (الافتراضي 21) |
| GET | `/reports/hr.leaveBalances`، `/reports/hr.advances`، `/reports/hr.employeeExpenses` | تقارير الموظفين الجديدة |

## 18. المالية: الإقفال والميزانية والاسترداد (2026-12-09)
| Method | Path | ملاحظات |
|---|---|---|
| GET | `/ledger/balance-sheet?at=` | `finance.ledger.view` + `reports.view_profit`. الأصول والخصوم وحقوق الملكية في تاريخ (الافتراضي النهارده)، مجمعة تحت الحسابات الرئيسية. فيها `profitEarlierYears` و`profitThisYear` (السنة المالية = السنة الميلادية)، و`balanced` |
| GET | `/ledger/periods` | `finance.ledger.view`: `{closedThrough, today, history[]}` |
| GET | `/ledger/periods/check?through=` | `finance.period.close`: اللي يمنع الإقفال، `{ready, pendingExpenses[], draftPayroll[]}` |
| POST | `/ledger/periods/close` | `finance.period.close`، والـ body `{through, note?}`. الأخطاء: `VALIDATION_FAILED` 422 (النهارده أو بعده)، `ALREADY_CLOSED` 409، `PERIOD_NOT_READY` 409 (فيها نفس تفاصيل check) |
| POST | `/ledger/periods/reopen` | `finance.period.reopen` (المالك بس)، والـ body `{reason}`. بيفتح آخر إقفال. `NOT_CLOSED` 409 لو مفيش إقفال |
| (أي قيد) | | قيد بتاريخ في فترة مقفولة ← `PERIOD_CLOSED` 409 فيها `{closedThrough, date}`. ده بيشمل المصروف (وقت تسجيله)، والقيد اليدوي، والمرتبات، وتسوية شركة الشحن. وكمان trigger في قاعدة البيانات بيرفضه |
| POST | `/ledger/entries/:id/reverse` | لو تاريخ القيد في فترة مقفولة، العكس بيتسجل بتاريخ النهارده |
| GET | `/expenses/employee-options` | `finance.expenses.create`: موظفين فروع المستخدم اللي خدمتهم ما انتهتش `{id, code, name}` |
| POST | `/expenses` | `employeeId` بيتأكد إنه موجود (وإلا `VALIDATION_FAILED` 422). المصروف ورد القائمة فيهم `employee: {id, code, name} \| null` |
| POST | `/suppliers/:id/refunds` | `suppliers.manage`، والـ body `{accountId, amount, reference?, notes?}`. قيد مدين الخزنة ودائن الموردين، والخزنة بتزيد، ورقم المستند `SRF-…`. الأخطاء: `NOTHING_TO_REFUND` 409، و`OVER_REFUND` 409 فيها `{owesUs}` |
| GET | `/suppliers/:id`، `/suppliers/:id/payments` | `totals.refunds`، و`kind: PAYMENT \| REFUND` لكل حركة |
| GET | `/orders/:id` | `invoice: {id, number, returnedTotal, returnable}`. المرتجع بعد التسليم بيتعمل بـ `POST /returns` على الفاتورة دي |

الصلاحيات الجديدة: `finance.period.close` (للمالك والمحاسب) و`finance.period.reopen` (للمالك بس). الأدوار الموجودة بتاخدها من الـ migration.

## 17. نواقص الشغل اليومي (2026-12-09)
| Method | Path | ملاحظات |
|---|---|---|
| POST / PATCH | `/users`، `/users/:id` | `employeeId` (uuid أو `null` لإلغاء الربط). `EMPLOYEE_LINKED` 409 لو الموظف مربوط بحساب تاني، و`VALIDATION_FAILED` 422 لو الموظف خدمته انتهت. الرد فيه `employee: {id, code, name, status} \| null` |
| GET | `/users/employee-options` | `users.manage`: الموظفين اللي خدمتهم ما انتهتش `{id, code, name, jobTitle, branch, linkedUser}`، من غير مرتبات |
| GET | `/pos/next-number` | `sales.invoice.create` + `X-Device-Id`: `{number}` رقم الفاتورة الجاية في فرع الجهاز، للعرض بس (ما بيحجزش رقم). الرقم الحقيقي بيتاخد لحظة الحفظ من عداد الفرع |
| GET | `/pos/salespeople` | `sales.invoice.create` + `X-Device-Id`: الموظفين الشغالين في فرع الجهاز `{id, code, name}` |
| POST | `/pos/invoices` | `salespersonId` اختياري، ولازم يبقى موظف شغال في فرع الجهاز وإلا `SALESPERSON_INVALID` 422. من غيره، البائع بيبقى الموظف المربوط بالمستخدم |
| GET | `/invoices/:id` | فيه `salespersonName` |
| PATCH | `/devices/:id` | `{name?, status?}` (`settings.manage`). `SHIFT_OPEN` 409 لو الجهاز بيتوقف وعليه وردية مفتوحة |

## 16. المرحلة 19 — التشغيل في المحل
- بيئة جديدة:
  - `HOST`: السيرفر بيسمع على `127.0.0.1` في المحل، وCaddy بس هو اللي بيكلم الشبكة على HTTPS.
  - `APP_VERSION`: بيظهر في `/system/health`.
  - `DISABLE_JOBS`.
- الواجهة والـ API على نفس العنوان: `https://erp.saadawy.local` و`https://<IP>`، والـ API تحت `/api/v1`.
- `http://<IP>/saadawy-ca.crt`: شهادة الجهة المحلية، والباقي بيتحوّل لـ HTTPS.
- أوامر على السيرفر (من غير HTTP): `node app/api/dist/system/cli.js health | backup | restore-file <archive.sdbk> --yes`.

## 15. تغييرات المرحلة 18
- `GET /system/health` فيه حقل جديد `arabicSearchIndexed`: لو `false`، إعداد لغة قاعدة البيانات (`LC_CTYPE = C`) بيخلي البحث العربي يقرا كل الأصناف.
- رموز أخطاء جديدة، الاتنين بيرجعوا مع `Retry-After`، وإعادة المحاولة آمنة (للبيع بنفس `Idempotency-Key`):
  - `SERVER_BUSY` 503: كل اتصالات قاعدة البيانات مشغولة. الطلب بيستنى لحد 10 ثواني قبل ما يرجع الخطأ ده.
  - `DB_UNAVAILABLE` 503: الاتصال بقاعدة البيانات اتقطع.
- `GET /products?q=`: نفس الرد. البحث بقى بيستخدم الفهارس، والعدد الكلي بيتحسب في استعلام لوحده.

## 14. المنفذ في المرحلة 17 (النسخ الاحتياطي) ✅

كل المسارات تحتاج `backup.manage` (عند "مدير النظام" بس افتراضيًا؛ "المالك" مش معاه).

| Method | Path | ملاحظات |
|---|---|---|
| GET | `/backups/status` | `{configured, toolsFound, busy, maintenance, policy, dir, secondary: {configured, path, reachable}, cloud: {configured, name}, lastSuccess, lastAttempt, lastVerified, nextDueAt, kept: {count, bytes}}`. بيشتغل حتى في وضع الصيانة |
| GET | `/backups?includePruned=&limit=` | النسخ الأحدث الأول: `{id, name, kind, status, sizeBytes, sha256, copies, verifiedAt, verifyResult, prunedAt, available, rows, tables, files, migration, triggeredBy}` |
| POST | `/backups/run` | نسخة يدوية دلوقتي (بترجع الصف حتى لو فشلت: `status: FAILED` و`error`) · `BACKUP_NOT_CONFIGURED` 409 · `BACKUP_TOOLS_MISSING` 409 · `BACKUP_BUSY` 409 |
| POST | `/backups/:id/verify` | اختبار استعادة على قاعدة بيانات منفصلة `<db>_restore_test` بتتمسح بعدها · `verifyResult = {ok, tables, rows, mismatches[], filesChecked, filesMissing, copies[], error?}` · `BACKUP_UNAVAILABLE` 409 |
| POST | `/backups/:id/restore` | `{confirm: 'استعادة' \| 'RESTORE', password}` · نسخة أمان `PRE_RESTORE` الأول، وبعدين `pg_restore --single-transaction` (يا كله يا مفيش) · `{ok, restoredFrom, safetyBackup, files: {restored, unchanged, missing}, signInAgain: true}` · `CONFIRMATION_REQUIRED` 422 · `PASSWORD_INVALID` 422 · `BACKUP_VERSION_MISMATCH` 409 · `RESTORE_FAILED` 500 (والبيانات ما اتغيرتش) |
| GET | `/backups/:id/download` | ملف النسخة المشفر نفسه (`.sdbk`) |
| PUT | `/backups/policy` | `{value: Policy}` (نفس `PUT /settings/backup.policy`، والاتنين محتاجين `backup.manage`) |

- **أثناء الاستعادة** أي طلب غير `/system/health` و`/backups/status` بيرجع `MAINTENANCE` 503، والمزامنة وفحص التنبيهات والنسخ التلقائي بيقفوا.
- **بعد الاستعادة:** كل الجلسات بتتقفل، وسجل النسخ نفسه بيفضل زي ما هو، وكل الأصناف المنشورة بتتحط في طابور المزامنة.
- **الإعداد:** `backup.policy = {enabled, everyMinutes, keepHours, keepDays, keepWeeks, keepManualDays, includeFiles, secondary, cloud, cloudEveryHours, verifyEveryDays}`. الافتراضي: تشغيل كل 60 دقيقة، والاحتفاظ بكل النسخ 48 ساعة، وبعدين واحدة لكل يوم 30 يوم، وبعدين واحدة لكل أسبوع 12 أسبوع، واليدوية 90 يوم، ونسخة سحابية كل 24 ساعة، واختبار استعادة تلقائي كل 7 أيام.
- **البيئة:** `BACKUP_DIR`، و`BACKUP_SECONDARY_DIR`، و`BACKUP_ENCRYPTION_KEY` (16 حرف على الأقل)، و`BACKUP_CLOUD_ENDPOINT` / `BUCKET` / `REGION` / `ACCESS_KEY` / `SECRET_KEY` (أي تخزين متوافق مع S3)، و`PG_BIN_DIR`.
- **شكل الملف:** `SAADAWYBK1` + salt + IV + AES-256-GCM (المفتاح من الـ passphrase بـ scrypt) + tag. جواه: طول الـ manifest + الـ manifest (عدد صفوف كل جدول، وإجمالي المدين والدائن، وآخر migration، وقائمة الملفات) + `pg_dump --format=custom` من snapshot متصدّر من نفس المعاملة اللي اتعدت فيها الصفوف.
- **الملفات المرفوعة** (صور وإيصالات) في `BACKUP_DIR/files/` مشفرة ملف ملف، وكل ملف بيتنسخ مرة واحدة بس.
- **التنبيه** `BACKUP_FAILED` (حالة، `maxAgeHours` = 3): آخر نسخة فشلت، أو مفيش نسخة ناجحة من 3 ساعات، أو النسخ على الجهاز التاني أو السحابة فشل، أو آخر اختبار استعادة فشل.

رموز أخطاء جديدة: `BARCODE_TAKEN` 409، `BARCODE_DUPLICATE` 409، `VERSION_MISMATCH` 409، `INSUFFICIENT_STOCK` 409 (`details.available`)، `INSUFFICIENT_BATCH_STOCK` 409، `BATCH_REQUIRED` 422، `HAS_STOCK` 409، `STOCKTAKE_OPEN` 409، `STOCKTAKE_STATE` 409، `IMPORT_INVALID` 422، `INVALID_IMAGE` 422.
