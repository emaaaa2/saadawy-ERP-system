import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { applyLocale, type Locale } from './i18n';

type Theme = 'light' | 'dark';

// UI preferences only (language/theme/sidebar) — never business data.
const PREFS_KEY = 'saadawy.prefs';
interface Prefs {
  locale: Locale;
  theme: Theme;
  sidebarCollapsed: boolean;
}

export function readPrefs(): Prefs {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<Prefs>;
    return {
      locale: p.locale === 'en' ? 'en' : 'ar',
      theme: p.theme ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'),
      sidebarCollapsed: p.sidebarCollapsed ?? false,
    };
  } catch {
    return { locale: 'ar', theme: 'light', sidebarCollapsed: false };
  }
}

interface PrefsApi extends Prefs {
  toggleLocale: () => void;
  toggleTheme: () => void;
  toggleSidebar: () => void;
}

const Ctx = createContext<PrefsApi | null>(null);

export function PrefsProvider({ children }: { children: ReactNode }) {
  const { i18n } = useTranslation();
  const [prefs, setPrefs] = useState(readPrefs);

  useEffect(() => {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    document.documentElement.classList.toggle('dark', prefs.theme === 'dark');
    applyLocale(prefs.locale);
    if (i18n.language !== prefs.locale) void i18n.changeLanguage(prefs.locale);
  }, [prefs, i18n]);

  const toggleLocale = useCallback(() => setPrefs((p) => ({ ...p, locale: p.locale === 'ar' ? 'en' : 'ar' })), []);
  const toggleTheme = useCallback(() => setPrefs((p) => ({ ...p, theme: p.theme === 'dark' ? 'light' : 'dark' })), []);
  const toggleSidebar = useCallback(() => setPrefs((p) => ({ ...p, sidebarCollapsed: !p.sidebarCollapsed })), []);

  const value = useMemo(() => ({ ...prefs, toggleLocale, toggleTheme, toggleSidebar }), [prefs, toggleLocale, toggleTheme, toggleSidebar]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function usePrefs() {
  const v = useContext(Ctx);
  if (!v) throw new Error('usePrefs outside PrefsProvider');
  return v;
}
