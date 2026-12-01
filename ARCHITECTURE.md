# SAADAWY ERP & POS — البنية التقنية (System Architecture)

> الحالة: **مسودة للمراجعة**. القرارات المشار إليها بـ `Dxx` موجودة في `REQUIREMENTS.md` §5.

## 1. الصورة العامة

```mermaid
flowchart LR
  subgraph LAN["شبكة المحل المحلية (LAN / Wi-Fi)"]
    C1["كاشير 1<br/>متصفح PWA"]
    C2["كاشير 2"]
    C3["كاشير 3"]
    L1["لابتوب 1..3<br/>إدارة / مخزون / حسابات"]
    subgraph MASTER["الجهاز الرئيسي — Master Host (IP ثابت)"]
      RP["Caddy<br/>HTTPS + ملفات الواجهة"]
      API["SAADAWY API<br/>NestJS"]
      WK["Worker<br/>Outbox / Sync / Backup / Jobs"]
      DB[("PostgreSQL 17")]
      FS[("ملفات: صور ومرفقات")]
    end
    NAS[("نسخة احتياطية ثانية<br/>NAS أو جهاز آخر")]
    PR["طابعات فواتير وباركود<br/>+ درج نقود"]
  end
  subgraph CLOUD["الإنترنت (اختياري للتشغيل)"]
    WEB["SAADAWY Website<br/>Nuxt + Supabase"]
    BK[("تخزين سحابي مشفر<br/>للنسخ الاحتياطية")]
  end
  C1 & C2 & C3 & L1 -- "HTTPS + WebSocket" --> RP --> API
  API --> DB
  API --> FS
  WK --> DB
  WK -- "Outbox → Adapter" --> WEB
  WEB -- "Webhook / Polling للأوردرات" --> WK
  WK -- "نسخ مشفرة" --> BK
  WK -- "نسخ كل ساعة" --> NAS
  C1 -. "طباعة" .-> PR
```

**المبدأ:** كل كتابة تشغيلية (بيع، شراء، مخزون، خزن) تتم على PostgreSQL في الجهاز الرئيسي داخل معاملة واحدة. الإنترنت لا يدخل في مسار أي عملية محلية؛ هو فقط وجهة للمزامنة والنسخ.

## 2. المكونات

| المكون | التقنية | المسؤولية |
|---|---|---|
| Web App | React 19 + TypeScript + Vite + Tailwind + shadcn/ui + TanStack Query/Router + i18next | كل الشاشات، RTL/LTR، PWA (تخزين الواجهة مؤقتًا فقط) |
| API | NestJS 11 + Prisma 6 + Zod | REST `/api/v1`، WebSocket، الصلاحيات، المعاملات |
| Worker | نفس الكود (NestJS standalone) كعملية منفصلة | Outbox dispatcher، استقبال أوردرات الموقع، النسخ الاحتياطي، التنبيهات المجدولة |
| Database | PostgreSQL 17 | المصدر الوحيد للحقيقة محليًا |
| Reverse proxy | Caddy | HTTPS بشهادة الـ CA المحلي (D03)، ضغط، تقديم ملفات الواجهة |
| ملفات | مجلد محلي `storage/` | صور الأصناف، المرفقات، النسخ الاحتياطية المؤقتة |

**لماذا لا Redis/Queue خارجي؟** لتقليل المكونات على جهاز المحل: الطوابير مبنية على جداول PostgreSQL باستخدام `SELECT … FOR UPDATE SKIP LOCKED`، وهو موثوق ومعاملاتي مع البيانات نفسها.

## 3. هيكل المشروع (Monorepo)

```
saadawy-erp-system/
├─ apps/
│  ├─ api/            NestJS (API + Worker entrypoints)
│  │  └─ src/modules/ auth, users, branches, catalog, inventory, purchasing,
│  │                  sales(pos), returns, customers, shipping, finance,
│  │                  expenses, hr, reports, notifications, settings,
│  │                  sync, integration, backup, audit
│  └─ web/            React app
├─ packages/
│  ├─ shared/         أنواع، Zod schemas، صلاحيات، حسابات المال (مشتركة بين api و web)
│  └─ money/          عمليات Decimal + التقريب + توزيع الخصم (مختبرة بشكل مستقل)
├─ prisma/            schema.prisma + migrations + seed (الإعدادات والأدوار فقط، لا بيانات وهمية)
├─ deploy/            Caddyfile، سكربتات خدمات Windows، docker-compose.yml
├─ tests/             e2e (Playwright)، load (k6)، سيناريوهات التزامن
└─ *.md               التوثيق
```

## 4. أنماط سلامة البيانات

### 4.1 المعاملات (Transactions)
اعتماد فاتورة البيع = **معاملة واحدة** تشمل:
1. قفل مفتاح Idempotency (`INSERT … ON CONFLICT DO NOTHING` في `idempotency_keys`).
2. حجز رقم الفاتورة من `document_sequences` (`SELECT … FOR UPDATE`).
3. لكل بند: `UPDATE inventory_balances SET on_hand = on_hand - q WHERE … AND on_hand - reserved >= q` — إن لم يتأثر صف ⇒ رفض البيع (منع السالب تحت التزامن بدون أقفال طويلة). + قيد `CHECK (on_hand >= 0)` كخط دفاع ثانٍ.
4. اختيار التشغيلات بـ FEFO وإنشاء `inventory_movements`.
5. حفظ تكلفة الوحدة (WAC) داخل `sales_items.unit_cost`.
6. `payments` + `financial_transactions` + `journal_entries/lines` (متزنة).
7. `audit_logs` + `outbox_events` (لتحديث مخزون الموقع).
8. COMMIT. أي فشل ⇒ لا شيء يُحفظ.

مستوى العزل: `READ COMMITTED` مع تحديثات شرطية ذرية؛ و`SERIALIZABLE` لعمليات الجرد والتسويات وإقفال الورديات.

### 4.2 Idempotency
- كل طلب كتابة من الواجهة يحمل `Idempotency-Key` (UUID يُولد عند فتح المسودة وليس عند الضغط).
- الضغط المتكرر أو إعادة الإرسال بعد انقطاع الشبكة يرجع نفس النتيجة المحفوظة ولا ينشئ فاتورة ثانية.
- زر الاعتماد يُعطل في الواجهة أثناء الطلب (طبقة إضافية فقط، وليس الضمان الأساسي).

### 4.3 Transactional Outbox + Sync Queue
```mermaid
sequenceDiagram
  participant POS as كاشير
  participant API
  participant DB as PostgreSQL
  participant W as Worker
  participant A as Website Adapter
  POS->>API: POST /sales/invoices (Idempotency-Key)
  API->>DB: BEGIN … فاتورة + مخزون + قيود + outbox_events … COMMIT
  API-->>POS: 201 + رقم الفاتورة
  loop كل بضع ثوانٍ / عند وجود إنترنت
    W->>DB: SELECT … FROM outbox_events WHERE status='PENDING' FOR UPDATE SKIP LOCKED
    W->>A: pushStock(variant, available)
    alt نجاح
      W->>DB: status = SENT
    else فشل/لا إنترنت
      W->>DB: attempts+1, next_attempt_at = backoff
    end
  end
```
- الحدث يُكتب في نفس معاملة العملية ⇒ لا يضيع أبدًا ولا يُرسل لعملية لم تكتمل.
- الإرسال **At-least-once** مع `event_id` كمفتاح Idempotency عند المستقبل ⇒ لا تكرار.
- Backoff أسي حتى 15 دقيقة، وبعد N محاولة يتحول إلى `DEAD` مع تنبيه.
- **ضغط الأحداث (Coalescing)**: تحديثات المخزون لنفس المتغير تُدمج؛ يُرسل الرصيد الأخير فقط.
- شاشة الحالة: اتصال LAN، اتصال الإنترنت، عدد المعلق، آخر مزامنة ناجحة، الأحداث الفاشلة مع زر إعادة المحاولة.

### 4.4 حل التعارضات
| البيانات | المالك | القاعدة |
|---|---|---|
| الأصناف، الأسعار، المخزون، حالة النشر | ERP | ERP يكتب دائمًا فوق الموقع |
| الأوردرات الجديدة | الموقع ينشئ، ERP يملك بعد الاستلام | تُستقبل مرة واحدة بمفتاح `external_order_id`؛ تغييرات الحالة بعد ذلك من ERP فقط |
| بيانات العميل | دمج | مطابقة برقم الهاتف الموحد؛ الحقول الفارغة تُستكمل، والمتعارضة تُعرض للمراجعة |
| أوردر موقع على كمية غير متاحة في ERP | — | يدخل بحالة `CONFLICT` في طابور التعارضات، تنبيه فوري، ولا يُحجز إلا بعد قرار المدير |

### 4.5 المعرفات
- كل جدول: `id UUID v7` (مرتب زمنيًا = أداء فهارس أفضل) — آمن للمزامنة بين الفروع.
- أرقام ظاهرة للمستخدم منفصلة: كود الصنف (1000+)، رقم الفاتورة `INV-01-000001` (يتضمن كود الفرع ⇒ لا تكرار بين الفروع مستقبلًا).

## 5. الأمان
- HTTPS داخلي (D03)، جلسات DB + Argon2id (D06)، CSRF token مزدوج، `helmet`، CORS مقصور على أصل التطبيق.
- **كل** Endpoint محمي بـ `@RequirePermission('sales.invoice.create')` + فحص الفرع المسموح؛ الواجهة تخفي الأزرار للتجربة فقط.
- حجب الحقول الحساسة على مستوى الـ API (سعر الشراء، الربح) حسب `products.view_cost` و `reports.view_profit`.
- Rate limiting: تسجيل الدخول (5 محاولات/15 دقيقة لكل مستخدم+IP ثم قفل مؤقت)، والـ API العام للموقع.
- مفاتيح API للموقع مخزنة **مُجزأة (hashed)**، وأسرار التطبيق في `.env` خارج المستودع، وتشفير مفاتيح الطرف الثالث في DB بمفتاح من `.env`.
- سجل العمليات `audit_logs`: صلاحية `INSERT` فقط لمستخدم قاعدة بيانات التطبيق (`REVOKE UPDATE, DELETE`)، وسلسلة Hash بين السجلات لكشف أي عبث.
- Prisma يستخدم استعلامات مُعلمة؛ أي SQL خام عبر `Prisma.sql` فقط.

## 6. الأداء
- Server-side pagination (Keyset للقوائم الكبيرة)، فهارس مركبة على أنماط البحث، و`pg_trgm` للبحث الجزئي بالاسم العربي/الإنجليزي.
- البحث بالباركود: فهرس فريد ⇒ مطابقة مباشرة O(log n).
- التقارير الثقيلة: Views/Materialized views تُحدَّث دوريًا + فهارس على `(branch_id, created_at)`.
- WebSocket (Socket.IO) لبث: تغير الأرصدة، أوردر جديد، تنبيهات، حالة المزامنة.

## 7. التشغيل على الجهاز الرئيسي (D02)
- PostgreSQL كخدمة Windows، API و Worker و Caddy كخدمات Windows (WinSW) بتشغيل تلقائي واستعادة تلقائية عند التوقف.
- IP ثابت عبر حجز DHCP في الراوتر + اسم `erp.saadawy.local`.
- الأجهزة الأخرى: متصفح فقط + تثبيت الشهادة الجذرية + "تثبيت كتطبيق" (PWA).
- الطباعة: طباعة المتصفح بقوالب CSS بمقاسات دقيقة (80/58 مم، A4، استيكر 25×38) كبداية. لدرج النقود والطباعة الصامتة: **Print Agent** صغير اختياري على أجهزة الكاشير (ESC/POS) — يُقرر بعد معرفة موديلات الطابعات.

## 8. التوسع للفروع (P3)
كل فرع: Local Host بنفس البنية. يضاف **Central Hub** سحابي يستقبل أحداث Outbox من الفروع (UUID + أرقام مستندات تحمل كود الفرع ⇒ لا تعارض معرفات). المخزون لكل فرع في `storage_locations` منفصل، والتحويلات بين الفروع حركات مخزون بحالة "في الطريق".
