import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { useQuery } from '@tanstack/react-query';
import {
  ChevronDown,
  Bookmark,
  ChartLine,
  KeyRound,
  Languages,
  Menu,
  X,
  LogOut,
  Moon,
  MonitorSmartphone,
  PanelLeftClose,
  PanelLeftOpen,
  Sun,
  Bell,
  ClipboardPlus,
  QrCode,
  Calculator,
  RotateCcw,
} from 'lucide-react';
import { Suspense, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { api, type HealthResponse } from '@/api';
import { useAuth } from '@/auth/auth';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { NAV_GROUPS, NAV_TOP, type NavLeaf } from './navTree';
import { NotificationBell } from '@/notifications/NotificationsPages';
import { usePrefs } from '@/prefs';

export function useHealth() {
  return useQuery({
    queryKey: ['health'],
    queryFn: ({ signal }) => api.get<HealthResponse>('/system/health', signal),
    refetchInterval: 10_000,
    retry: false,
  });
}

export function StatusDot({ ok, pending }: { ok: boolean; pending?: boolean }) {
  const color = pending ? 'bg-champagne' : ok ? 'bg-sage' : 'bg-red-600';
  return <span className={`inline-block size-2.5 shrink-0 rounded-full ${color}`} aria-hidden />;
}

function ConnectionPill() {
  const { t } = useTranslation();
  const health = useHealth();
  const ok = health.isSuccess && health.data.database === 'up';
  return (
    <span className="hidden items-center gap-1.5 rounded-full border border-stone-200 bg-surface px-3 py-1 text-xs sm:flex" title={t('server')}>
      <StatusDot ok={ok} pending={health.isPending} />
      <span>{`${t('server')}: ${health.isPending ? t('checking') : ok ? t('online') : t('offline')}`}</span>
    </span>
  );
}

interface NavItem {
  to: string;
  label: string;
  icon: ReactNode;
  permission?: string;
}

const NAV_OPEN_KEY = 'saadawy.nav.open.v2';

export function Layout() {
  const { t, i18n } = useTranslation();
  const { me, can, logout } = useAuth();
  const prefs = usePrefs();
  const navigate = useNavigate();
  const location = useLocation();
  // Phones and small tablets: the sidebar is a drawer opened from the header, closed after every navigation.
  const [drawer, setDrawer] = useState(false);
  useEffect(() => setDrawer(false), [location.pathname]);
  useEffect(() => {
    const wide = window.matchMedia('(min-width: 768px)');
    const close = () => wide.matches && setDrawer(false);
    wide.addEventListener('change', close);
    return () => wide.removeEventListener('change', close);
  }, []);
  const collapsed = prefs.sidebarCollapsed && !drawer;

  // Keyboard shortcut (R04): Ctrl+B toggles the sidebar.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        prefs.toggleSidebar();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [prefs]);

  // Sidebar named and grouped as in the shop's old system (navTree.tsx); each link shows only with its permissions.
  const lang = i18n.language === 'en' ? 'en' : 'ar';
  const visible = (l: NavLeaf) => !l.perms || can(...l.perms);
  const toItem = (l: NavLeaf): NavItem => ({ to: l.to, label: l[lang], icon: l.icon });
  const main = NAV_TOP.filter(visible).map(toItem);
  const groups = NAV_GROUPS.map((g) => ({
    key: g.key,
    label: g[lang],
    icon: g.icon,
    sections: g.sections.map((sec) => ({ label: sec[lang], items: sec.items.filter(visible).map(toItem) })).filter((sec) => sec.items.length),
  }))
    .map((g) => ({ ...g, items: g.sections.flatMap((sec) => sec.items) }))
    .filter((g) => g.items.length);
  // The page on screen = the longest link that matches the address (so "/products/new" is not also "/products").
  const activeTo = [...main, ...groups.flatMap((g) => g.items)]
    .map((i) => i.to)
    .filter((to) => location.pathname === to || (to !== '/' && location.pathname.startsWith(`${to}/`)))
    .sort((a, b) => b.length - a.length)[0];

  // Sections open and close with an arrow, as in the old system. The section of the page on screen opens by itself;
  // what the user opened or closed is remembered on this device.
  const [openGroups, setOpenGroups] = useState<Set<string>>(() => {
    try {
      // First visit on this device: Sales and its entry pages open, where a cashier works.
      return new Set(JSON.parse(localStorage.getItem(NAV_OPEN_KEY) ?? '["sales","sales.0"]') as string[]);
    } catch {
      return new Set();
    }
  });
  const saveOpen = (next: Set<string>) => {
    setOpenGroups(next);
    localStorage.setItem(NAV_OPEN_KEY, JSON.stringify([...next]));
  };
  const toggleGroup = (key: string) => {
    const next = new Set(openGroups);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    saveOpen(next);
  };
  // A sub-section ("مدخلات…" / "تقارير…") opens and closes on its own too; its key is "<group>.<index>".
  const activeGroup = groups.find((g) => g.items.some((i) => i.to === activeTo))?.key;
  const activeSection = groups.flatMap((g) => g.sections.map((sec, i) => ({ key: `${g.key}.${i}`, sec }))).find((x) => x.sec.label && x.sec.items.some((i) => i.to === activeTo))?.key;
  useEffect(() => {
    const need = [activeGroup, activeSection].filter((k): k is string => !!k && !openGroups.has(k));
    if (need.length) saveOpen(new Set([...openGroups, ...need]));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the page changes section
  }, [activeGroup, activeSection]);

  const renderItem = (item: NavItem) => (
    <NavLink
      key={item.to}
      to={item.to}
      title={collapsed ? item.label : undefined}
      aria-current={item.to === activeTo ? 'page' : undefined}
      className={() =>
        cn(
          'flex items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors [&_svg]:size-4 [&_svg]:shrink-0',
          item.to === activeTo ? 'bg-gold text-white dark:text-page' : 'text-beige/80 hover:bg-white/10 hover:text-beige',
          collapsed && 'justify-center px-0',
        )
      }
    >
      {item.icon}
      {!collapsed && <span className="min-w-0 leading-snug">{item.label}</span>}
    </NavLink>
  );

  const roleNames = me?.roles.map((r) => (i18n.language === 'ar' ? r.nameAr : r.nameEn)).join('، ');

  return (
    <div className="flex h-full">
      {drawer && <div className="fixed inset-0 z-40 bg-black/40 md:hidden" onClick={() => setDrawer(false)} aria-hidden />}
      <aside
        className={cn(
          'shrink-0 flex-col bg-[#2f3d35] text-beige transition-[width] duration-200 dark:bg-surface dark:border-e dark:border-stone-200',
          drawer ? 'fixed inset-y-0 start-0 z-50 flex w-72 max-w-[85vw] shadow-xl' : 'hidden md:flex',
          collapsed ? 'w-16' : 'md:w-72',
        )}
      >
        {drawer && (
          <button onClick={() => setDrawer(false)} title={t('common.close')} aria-label={t('common.close')} className="absolute end-2 top-2 rounded-md p-1.5 text-beige/70 hover:text-beige md:hidden [&_svg]:size-5">
            <X />
          </button>
        )}
        {/* Brand: same logo files as the Saadawy Store website (beige on the dark sidebar). Clicking it goes home. */}
        <NavLink
          to="/"
          title={t('nav.home')}
          aria-label={t('nav.home')}
          className={cn('flex items-center justify-center border-b border-white/10 hover:bg-white/5', collapsed ? 'h-14 px-0' : 'h-24 px-4')}
        >
          {collapsed ? (
            <img src="/brand/logo-icon-beige.svg" alt="" className="size-9" />
          ) : (
            <img src="/brand/logo-trimmed-beige.svg" alt="" className="h-16 w-auto" />
          )}
        </NavLink>
        <nav className="flex flex-1 flex-col gap-1 overflow-y-auto p-2">
          {main.map(renderItem)}
          {groups.map((g) => {
            const hasActive = g.items.some((i) => i.to === activeTo);
            // Icons-only sidebar: one icon per section; it widens the sidebar with that section open.
            if (collapsed)
              return (
                <button
                  key={g.key}
                  type="button"
                  title={g.label}
                  aria-label={g.label}
                  onClick={() => {
                    if (!openGroups.has(g.key)) toggleGroup(g.key);
                    prefs.toggleSidebar();
                  }}
                  className={cn('flex justify-center rounded-md py-2 transition-colors hover:bg-white/10 [&_svg]:size-4', hasActive ? 'bg-gold text-white dark:text-page' : 'text-beige/80')}
                >
                  {g.icon}
                </button>
              );
            const isOpen = openGroups.has(g.key);
            return (
              <div key={g.key} className="mt-1">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() => toggleGroup(g.key)}
                  className={cn(
                    'flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors hover:bg-white/10 [&_svg]:size-4 [&_svg]:shrink-0',
                    hasActive && !isOpen ? 'text-gold' : 'text-beige',
                  )}
                >
                  {g.icon}
                  <span className="flex-1 truncate text-start">{g.label}</span>
                  <ChevronDown className={cn('transition-transform', !isOpen && (i18n.dir() === 'rtl' ? 'rotate-90' : '-rotate-90'))} />
                </button>
                {isOpen && (
                  <div className="mt-1 flex flex-col gap-1 border-s border-white/10 ms-5 ps-1">
                    {g.sections.map((sec, i) => {
                      if (!sec.label) return <div key={i} className="flex flex-col gap-1">{sec.items.map(renderItem)}</div>;
                      const key = `${g.key}.${i}`;
                      const secOpen = openGroups.has(key);
                      const secActive = sec.items.some((x) => x.to === activeTo);
                      return (
                        <div key={key} className="flex flex-col gap-1">
                          <button
                            type="button"
                            aria-expanded={secOpen}
                            onClick={() => toggleGroup(key)}
                            className={cn(
                              'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[13px] transition-colors hover:bg-white/10 [&_svg]:size-3.5 [&_svg]:shrink-0',
                              secActive && !secOpen ? 'text-gold' : 'text-beige/90',
                            )}
                          >
                            {i === 0 ? <Bookmark /> : <ChartLine />}
                            <span className="flex-1 text-start leading-snug">{sec.label}</span>
                            <ChevronDown className={cn('transition-transform', !secOpen && (i18n.dir() === 'rtl' ? 'rotate-90' : '-rotate-90'))} />
                          </button>
                          {secOpen && <div className="flex flex-col gap-1 border-s border-white/10 ms-3 ps-1">{sec.items.map(renderItem)}</div>}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </nav>
        <button
          onClick={prefs.toggleSidebar}
          title={t('nav.collapse')}
          className="hidden h-10 items-center justify-center border-t border-white/10 text-beige/70 hover:text-beige md:flex [&_svg]:size-4"
        >
          {collapsed === (i18n.dir() === 'rtl') ? <PanelLeftOpen /> : <PanelLeftClose />}
        </button>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-stone-200 bg-surface px-2 sm:gap-3 sm:px-4">
          <div className="flex min-w-0 items-center gap-1">
            <Button variant="ghost" size="icon" className="shrink-0 md:hidden" onClick={() => setDrawer(true)} title={t('nav.menu')} aria-label={t('nav.menu')}>
              <Menu />
            </Button>
            <div className="min-w-0 truncate text-sm text-stone-500">{me?.branches.map((b) => b.nameAr).join('، ')}</div>
          </div>
          <div className="flex shrink-0 items-center gap-1 sm:gap-2">
            <ConnectionPill />
            <NotificationBell />
            <Button variant="ghost" size="icon" onClick={prefs.toggleTheme} title={prefs.theme === 'dark' ? t('themeLight') : t('themeDark')}>
              {prefs.theme === 'dark' ? <Sun /> : <Moon />}
            </Button>
            <Button variant="ghost" size="sm" onClick={prefs.toggleLocale}>
              <Languages />
              <span className="hidden sm:inline">{t('language')}</span>
            </Button>
            <DropdownMenu.Root dir={i18n.dir()}>
              <DropdownMenu.Trigger asChild>
                <Button variant="outline" size="sm" className="max-w-56">
                  <span className="grid size-6 place-items-center rounded-full bg-tint text-xs font-semibold">{me?.user.displayName.slice(0, 1)}</span>
                  <span className="hidden truncate md:inline">{me?.user.displayName}</span>
                  <ChevronDown />
                </Button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content align="end" sideOffset={6} className="z-50 min-w-56 rounded-lg border border-stone-200 bg-surface p-1 text-ink shadow-lg">
                  <div className="px-3 py-2">
                    <p className="text-sm font-medium">{me?.user.displayName}</p>
                    <p className="text-xs text-stone-500">{roleNames}</p>
                  </div>
                  <DropdownMenu.Separator className="my-1 h-px bg-stone-200" />
                  {[
                    { label: t('nav.notifications'), icon: <Bell />, onSelect: () => navigate('/notifications') },
                    { label: t('nav.mySessions'), icon: <MonitorSmartphone />, onSelect: () => navigate('/sessions') },
                    { label: t('nav.changePassword'), icon: <KeyRound />, onSelect: () => navigate('/change-password') },
                    { label: t('nav.logout'), icon: <LogOut />, onSelect: () => void logout() },
                  ].map((item) => (
                    <DropdownMenu.Item
                      key={item.label}
                      onSelect={item.onSelect}
                      className="flex cursor-pointer items-center gap-2 rounded-md px-3 py-2 text-sm outline-none data-[highlighted]:bg-tint/50 [&_svg]:size-4"
                    >
                      {item.icon}
                      {item.label}
                    </DropdownMenu.Item>
                  ))}
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
        </header>
        <QuickBar />
        <main className="min-w-0 flex-1 overflow-y-auto p-3 sm:p-4 md:p-6">
          <Suspense fallback={<div className="grid h-40 place-items-center text-sm text-stone-500">{t('common.loading')}</div>}>
            <Outlet />
          </Suspense>
        </main>
      </div>
    </div>
  );
}

/**
 * Always-visible shortcuts under the header, as in the shop's old system: new item, print barcodes, POS invoice,
 * sales returns. It stays put while the page scrolls; each button shows only with its permission.
 */
function QuickBar() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const items = [
    { to: '/products/new', label: t('nav.quickNewProduct'), icon: <ClipboardPlus />, permission: 'products.create' as const },
    { to: '/barcodes', label: t('nav.quickBarcodes'), icon: <QrCode />, permission: 'barcodes.print' as const },
    { to: '/pos', label: t('nav.quickPos'), icon: <Calculator />, permission: 'sales.invoice.create' as const },
    { to: '/returns', label: t('nav.quickReturns'), icon: <RotateCcw />, permission: 'sales.invoice.view' as const },
  ].filter((i) => can(i.permission));
  if (!items.length) return null;
  return (
    <nav aria-label={t('nav.quickBar')} className="flex shrink-0 gap-1 overflow-x-auto border-b border-stone-200 bg-surface px-2 py-1 print:hidden sm:px-4">
      {items.map((i) => (
        <NavLink
          key={i.to}
          to={i.to}
          end
          className={({ isActive }) =>
            cn(
              'flex min-w-20 shrink-0 flex-col items-center justify-center gap-0.5 rounded-md px-2 py-1 text-xs font-medium text-ink hover:bg-tint/50 [&_svg]:size-5',
              isActive && 'bg-tint text-olive dark:text-gold',
            )
          }
        >
          {i.icon}
          <span className="whitespace-nowrap">{i.label}</span>
        </NavLink>
      ))}
    </nav>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: string; actions?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3 sm:mb-6">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold break-words sm:text-2xl">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-stone-500">{subtitle}</p>}
      </div>
      {/* Buttons wrap onto a new line on narrow screens instead of pushing the page wider. */}
      {actions && <div className="flex max-w-full flex-wrap gap-2 [&>div]:flex-wrap">{actions}</div>}
    </div>
  );
}
