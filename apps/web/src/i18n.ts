import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { APP_DEFAULTS } from '@saadawy/shared';

export type Locale = 'ar' | 'en';

export const resources = {
  ar: {
    translation: {
      appName: 'سعداوي ERP',
      language: 'English',
      themeLight: 'الوضع الفاتح',
      themeDark: 'الوضع الداكن',
      server: 'الخادم الرئيسي',
      database: 'قاعدة البيانات',
      online: 'متصل',
      offline: 'غير متصل',
      checking: 'جارٍ الفحص…',
      setupTitle: 'إعداد النظام',
      setupBody: 'تم تجهيز الأساس التقني: قاعدة البيانات، الخادم، والواجهة. الوحدات التشغيلية تُضاف تباعًا حسب خطة التنفيذ.',
      migrations: 'ترحيلات قاعدة البيانات المطبقة',
      serverTime: 'وقت الخادم',
      retry: 'إعادة الفحص',
    },
  },
  en: {
    translation: {
      appName: 'SAADAWY ERP',
      language: 'العربية',
      themeLight: 'Light mode',
      themeDark: 'Dark mode',
      server: 'Master server',
      database: 'Database',
      online: 'Online',
      offline: 'Offline',
      checking: 'Checking…',
      setupTitle: 'System setup',
      setupBody: 'The technical foundation is ready: database, server and interface. Operational modules are added step by step following the implementation plan.',
      migrations: 'Applied database migrations',
      serverTime: 'Server time',
      retry: 'Check again',
    },
  },
} as const;

export function directionOf(locale: Locale): 'rtl' | 'ltr' {
  return locale === 'ar' ? 'rtl' : 'ltr';
}

/** Applies language + direction to <html>, so RTL/LTR flips the whole layout. */
export function applyLocale(locale: Locale) {
  document.documentElement.lang = locale;
  document.documentElement.dir = directionOf(locale);
}

export function formatDateTime(iso: string, locale: Locale) {
  return new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-GB', {
    dateStyle: 'medium',
    timeStyle: 'medium',
    timeZone: APP_DEFAULTS.timeZone,
  }).format(new Date(iso));
}

export function initI18n(locale: Locale) {
  void i18n.use(initReactI18next).init({
    resources,
    lng: locale,
    fallbackLng: 'ar',
    interpolation: { escapeValue: false },
  });
  applyLocale(locale);
  return i18n;
}
