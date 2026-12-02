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
| GET | `/products?q=&categoryId=&brandId=&status=&published=&stock=OUT\|LOW\|OK&expiry=EXPIRED\|SOON\|OK&attribute=&sort=&page=&pageSize=` | `products.view` | `q` يطابق الاسم أو الكود أو أي باركود |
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

رموز أخطاء جديدة: `BARCODE_TAKEN` 409، `BARCODE_DUPLICATE` 409، `VERSION_MISMATCH` 409، `INSUFFICIENT_STOCK` 409 (`details.available`)، `INSUFFICIENT_BATCH_STOCK` 409، `BATCH_REQUIRED` 422، `HAS_STOCK` 409، `STOCKTAKE_OPEN` 409، `STOCKTAKE_STATE` 409، `IMPORT_INVALID` 422، `INVALID_IMAGE` 422.
