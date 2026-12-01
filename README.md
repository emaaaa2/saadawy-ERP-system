# SAADAWY ERP & POS

نظام ERP ونقطة بيع لبراند **سعداوي** (إكسسوارات، مستحضرات تجميل، عناية شخصية) — يعمل محليًا على جهاز رئيسي داخل المحل ويُفتح من المتصفح على أجهزة الكاشير واللابتوب، ويزامن مع الموقع الإلكتروني والسحابة عند توفر الإنترنت.

> **الحالة الحالية:** تم التصميم (المراحل 1–5) وهيكل المشروع (المرحلة 6). انظر [`PROJECT_STATUS.md`](PROJECT_STATUS.md).

## التوثيق
| الملف | المحتوى |
|---|---|
| [REQUIREMENTS.md](REQUIREMENTS.md) | تحليل المتطلبات + القرارات المعتمدة + الأسئلة المفتوحة |
| [ARCHITECTURE.md](ARCHITECTURE.md) | البنية التقنية، المزامنة، الأمان |
| [DATABASE_SCHEMA.md](DATABASE_SCHEMA.md) | قاعدة البيانات، ERD، قواعد القيود المحاسبية |
| [API_DOCUMENTATION.md](API_DOCUMENTATION.md) | عقود الـ API |
| [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) | خطة التنفيذ على 20 مرحلة |
| [PROJECT_STATUS.md](PROJECT_STATUS.md) | ما تم وما لم يتم |
| [TESTING.md](TESTING.md) | الاختبارات ونتائجها |
| [CHANGELOG.md](CHANGELOG.md) | سجل التغييرات |

الملفات التالية تُكتب في مراحلها: `WEBSITE_INTEGRATION.md` (16)، `BACKUP_RESTORE.md` (17)، `DEPLOYMENT.md` (19)، `USER_GUIDE.md` (20).

## التقنيات (معتمدة — D01)
NestJS · Prisma · PostgreSQL 17 · React 19 · Vite · TypeScript · Tailwind · shadcn/ui · WebSocket · Caddy (HTTPS)

## للمطورين

المتطلبات: Node.js 22 أو أحدث.

```bash
npm install
cp .env.example .env        # ثم عدّل القيم؛ للتطوير استخدم قاعدة المنفذ 5433 (انظر TESTING.md)
npm run db:start            # في نافذة منفصلة: PostgreSQL 17 للتطوير بدون تثبيت
npm run db:deploy           # تطبيق الـ migrations
npm run build -w @saadawy/shared
npm run dev:api             # http://localhost:3000/api/v1/system/health
npm run dev:web             # http://localhost:5173
```

| المجلد | المحتوى |
|---|---|
| `packages/shared` | حسابات المال، الصلاحيات، أدوات مشتركة |
| `apps/api` | NestJS API |
| `apps/web` | واجهة React |
| `prisma/` | المخطط والـ migrations |
| `tests/db` | اختبارات قيود قاعدة البيانات |
| `deploy/` | Docker Compose للتطوير، وملفات التثبيت لاحقًا |
