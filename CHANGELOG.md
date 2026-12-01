# Changelog

## [Unreleased]
### Added — المرحلة 6 (2026-12-01)
- Monorepo (npm workspaces): packages/shared، apps/api (NestJS 11)، apps/web (React 19 + Vite + Tailwind 4).
- حسابات المال بـ Decimal، توزيع الخصم، WAC، توحيد أرقام الهواتف، كتالوج الصلاحيات والأدوار.
- Migrations: الأولي + القيود (مخزون غير سالب، قيود متزنة، جداول append-only، فهارس trigram).
- قاعدة تطوير مدمجة (`npm run db:start`) و `deploy/docker-compose.dev.yml`.
- 41 اختبارًا (shared، قيود القاعدة، API، الواجهة) — TESTING.md.
### Changed
- اعتماد القرارات D01–D18؛ استخدام npm workspaces بدل pnpm (لا يحتاج تثبيت أداة إضافية).

### Added — 2026-12-01
- تحليل المتطلبات وقائمة القرارات (REQUIREMENTS.md).
- البنية التقنية (ARCHITECTURE.md).
- مخطط قاعدة البيانات Prisma (73 جدولًا) + قيود PostgreSQL الإضافية + DATABASE_SCHEMA.md.
- عقود الـ API (API_DOCUMENTATION.md) وخطة التنفيذ (IMPLEMENTATION_PLAN.md).
