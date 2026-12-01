import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { apiGet, type HealthResponse } from './api';
import { applyLocale, formatDateTime, type Locale } from './i18n';

type Theme = 'light' | 'dark';

// UI preferences only (language/theme) — never business data.
const PREFS_KEY = 'saadawy.prefs';
export function readPrefs(): { locale: Locale; theme: Theme } {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<{ locale: Locale; theme: Theme }>;
    return {
      locale: p.locale === 'en' ? 'en' : 'ar',
      theme: p.theme ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'),
    };
  } catch {
    return { locale: 'ar', theme: 'light' };
  }
}

function StatusDot({ ok, pending }: { ok: boolean; pending?: boolean }) {
  const color = pending ? 'bg-amber-400' : ok ? 'bg-emerald-500' : 'bg-red-500';
  return <span className={`inline-block size-2.5 rounded-full ${color}`} aria-hidden />;
}

export function App() {
  const { t, i18n } = useTranslation();
  const [prefs, setPrefs] = useState(readPrefs);

  useEffect(() => {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    document.documentElement.classList.toggle('dark', prefs.theme === 'dark');
    applyLocale(prefs.locale);
    void i18n.changeLanguage(prefs.locale);
  }, [prefs, i18n]);

  const health = useQuery({
    queryKey: ['health'],
    queryFn: ({ signal }) => apiGet<HealthResponse>('/system/health', signal),
    refetchInterval: 10_000,
    retry: false,
  });

  const serverOk = health.isSuccess;
  const dbOk = health.data?.database === 'up';

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center justify-between gap-4 border-b border-slate-200 bg-white px-4 py-3 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center gap-3">
          <div className="grid size-9 place-items-center rounded-lg bg-brand-600 font-bold text-white">S</div>
          <h1 className="text-lg font-semibold">{t('appName')}</h1>
        </div>
        <div className="flex items-center gap-2 text-sm">
          <span className="flex items-center gap-1.5 rounded-full border border-slate-200 px-3 py-1 dark:border-slate-700">
            <StatusDot ok={serverOk} pending={health.isPending} />
            <span>{`${t('server')}: ${health.isPending ? t('checking') : serverOk ? t('online') : t('offline')}`}</span>
          </span>
          <button
            type="button"
            className="rounded-md border border-slate-200 px-3 py-1 hover:bg-slate-100 dark:border-slate-700 dark:hover:bg-slate-800"
            onClick={() => setPrefs((p) => ({ ...p, theme: p.theme === 'dark' ? 'light' : 'dark' }))}
          >
            {prefs.theme === 'dark' ? t('themeLight') : t('themeDark')}
          </button>
          <button
            type="button"
            className="rounded-md border border-slate-200 px-3 py-1 hover:bg-slate-100 dark:border-slate-700 dark:hover:bg-slate-800"
            onClick={() => setPrefs((p) => ({ ...p, locale: p.locale === 'ar' ? 'en' : 'ar' }))}
          >
            {t('language')}
          </button>
        </div>
      </header>

      <main className="mx-auto w-full max-w-3xl flex-1 p-6">
        <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900">
          <h2 className="mb-2 text-xl font-semibold">{t('setupTitle')}</h2>
          <p className="mb-6 text-slate-600 dark:text-slate-400">{t('setupBody')}</p>
          <dl className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-lg bg-slate-50 p-4 dark:bg-slate-800/60">
              <dt className="text-sm text-slate-500">{t('server')}</dt>
              <dd className="mt-1 flex items-center gap-2 font-medium">
                <StatusDot ok={serverOk} pending={health.isPending} />
                {health.isPending ? t('checking') : serverOk ? t('online') : t('offline')}
              </dd>
            </div>
            <div className="rounded-lg bg-slate-50 p-4 dark:bg-slate-800/60">
              <dt className="text-sm text-slate-500">{t('database')}</dt>
              <dd className="mt-1 flex items-center gap-2 font-medium">
                <StatusDot ok={dbOk} pending={health.isPending} />
                {health.isPending ? t('checking') : dbOk ? t('online') : t('offline')}
              </dd>
            </div>
            <div className="rounded-lg bg-slate-50 p-4 dark:bg-slate-800/60">
              <dt className="text-sm text-slate-500">{t('migrations')}</dt>
              <dd className="mt-1 font-medium tabular-nums">{health.data?.migrations ?? '—'}</dd>
            </div>
            <div className="rounded-lg bg-slate-50 p-4 dark:bg-slate-800/60">
              <dt className="text-sm text-slate-500">{t('serverTime')}</dt>
              <dd className="mt-1 font-medium tabular-nums">
                {health.data ? formatDateTime(health.data.serverTime, prefs.locale) : '—'}
              </dd>
            </div>
          </dl>
          <button
            type="button"
            className="mt-6 rounded-md bg-brand-600 px-4 py-2 font-medium text-white hover:bg-brand-700 disabled:opacity-60"
            disabled={health.isFetching}
            onClick={() => void health.refetch()}
          >
            {t('retry')}
          </button>
        </section>
      </main>
    </div>
  );
}
