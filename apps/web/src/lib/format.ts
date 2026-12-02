import { APP_DEFAULTS } from '@saadawy/shared';
import type { Locale } from '@/i18n';

const moneyFmt = new Map<Locale, Intl.NumberFormat>();
const numFmt = new Map<Locale, Intl.NumberFormat>();

/** EGP amounts from API decimal strings (never parsed for arithmetic — display only). */
export function formatMoney(value: string | number | null | undefined, locale: Locale) {
  if (value === null || value === undefined || value === '') return '—';
  if (!moneyFmt.has(locale)) {
    moneyFmt.set(
      locale,
      new Intl.NumberFormat(locale === 'ar' ? 'ar-EG' : 'en-EG', { style: 'currency', currency: APP_DEFAULTS.currency, minimumFractionDigits: 2 }),
    );
  }
  return moneyFmt.get(locale)!.format(Number(value));
}

export function formatNumber(value: number | string | null | undefined, locale: Locale) {
  if (value === null || value === undefined || value === '') return '—';
  if (!numFmt.has(locale)) numFmt.set(locale, new Intl.NumberFormat(locale === 'ar' ? 'ar-EG' : 'en-GB'));
  return numFmt.get(locale)!.format(Number(value));
}

export function formatDate(iso: string | Date | null | undefined, locale: Locale) {
  if (!iso) return '—';
  return new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-GB', { dateStyle: 'medium', timeZone: APP_DEFAULTS.timeZone }).format(new Date(iso));
}

/** Image URL for a stored product picture (served by the API to signed-in users). */
export const fileUrl = (path: string | null | undefined) => (path ? `/api/v1/files/${path}` : null);

/** Triggers a browser download of an authenticated API file. */
export async function download(path: string, filename: string) {
  const res = await fetch(`/api/v1${path}`, { credentials: 'include' });
  if (!res.ok) throw new Error(String(res.status));
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5_000);
}
