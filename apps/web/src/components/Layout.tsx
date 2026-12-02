import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { useQuery } from '@tanstack/react-query';
import {
  ChevronDown,
  KeyRound,
  Barcode,
  Boxes,
  ClipboardCheck,
  FolderTree,
  LayoutDashboard,
  Package,
  Languages,
  LogOut,
  Moon,
  MonitorSmartphone,
  PanelLeftClose,
  PanelLeftOpen,
  ScrollText,
  ShieldCheck,
  Sun,
  Users,
} from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { NavLink, Outlet, useNavigate } from 'react-router';
import { api, type HealthResponse } from '@/api';
import { useAuth } from '@/auth/auth';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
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

export function Layout() {
  const { t, i18n } = useTranslation();
  const { me, can, logout } = useAuth();
  const prefs = usePrefs();
  const navigate = useNavigate();
  const collapsed = prefs.sidebarCollapsed;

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

  const main: NavItem[] = [{ to: '/', label: t('nav.home'), icon: <LayoutDashboard /> }];
  const catalog: NavItem[] = [
    { to: '/products', label: t('nav.products'), icon: <Package />, permission: 'products.view' },
    { to: '/taxonomy', label: t('nav.taxonomy'), icon: <FolderTree />, permission: 'products.view' },
    { to: '/barcodes', label: t('nav.barcodes'), icon: <Barcode />, permission: 'barcodes.print' },
    { to: '/inventory', label: t('nav.inventory'), icon: <Boxes />, permission: 'inventory.view' },
    { to: '/stocktakes', label: t('nav.stocktake'), icon: <ClipboardCheck />, permission: 'stocktake.count' },
  ].filter((i) => !i.permission || can(i.permission));
  const admin: NavItem[] = [
    { to: '/users', label: t('nav.users'), icon: <Users />, permission: 'users.manage' },
    { to: '/roles', label: t('nav.roles'), icon: <ShieldCheck />, permission: 'users.manage' },
    { to: '/audit', label: t('nav.audit'), icon: <ScrollText />, permission: 'audit.view' },
  ].filter((i) => !i.permission || can(i.permission));

  const renderItem = (item: NavItem) => (
    <NavLink
      key={item.to}
      to={item.to}
      end={item.to === '/'}
      title={collapsed ? item.label : undefined}
      className={({ isActive }) =>
        cn(
          'flex items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors [&_svg]:size-4 [&_svg]:shrink-0',
          isActive ? 'bg-gold text-white dark:text-page' : 'text-beige/80 hover:bg-white/10 hover:text-beige',
          collapsed && 'justify-center px-0',
        )
      }
    >
      {item.icon}
      {!collapsed && <span className="truncate">{item.label}</span>}
    </NavLink>
  );

  const roleNames = me?.roles.map((r) => (i18n.language === 'ar' ? r.nameAr : r.nameEn)).join('، ');

  return (
    <div className="flex h-full">
      <aside
        className={cn(
          'flex shrink-0 flex-col bg-[#2f3d35] text-beige transition-[width] duration-200 dark:bg-surface dark:border-e dark:border-stone-200',
          collapsed ? 'w-16' : 'w-60',
        )}
      >
        <div className={cn('flex h-14 items-center gap-3 border-b border-white/10 px-4', collapsed && 'justify-center px-0')}>
          <div className="grid size-8 shrink-0 place-items-center rounded-md bg-gold font-bold text-white">S</div>
          {!collapsed && <span className="truncate font-semibold tracking-wide">SAADAWY</span>}
        </div>
        <nav className="flex flex-1 flex-col gap-1 overflow-y-auto p-2">
          {main.map(renderItem)}
          {catalog.length > 0 && (
            <>
              {!collapsed && <p className="mt-4 px-3 pb-1 text-[11px] font-medium uppercase tracking-wider text-beige/50">{t('nav.catalog')}</p>}
              {collapsed && <div className="my-2 border-t border-white/10" />}
              {catalog.map(renderItem)}
            </>
          )}
          {admin.length > 0 && (
            <>
              {!collapsed && <p className="mt-4 px-3 pb-1 text-[11px] font-medium uppercase tracking-wider text-beige/50">{t('nav.administration')}</p>}
              {collapsed && <div className="my-2 border-t border-white/10" />}
              {admin.map(renderItem)}
            </>
          )}
        </nav>
        <button
          onClick={prefs.toggleSidebar}
          title={t('nav.collapse')}
          className="flex h-10 items-center justify-center border-t border-white/10 text-beige/70 hover:text-beige [&_svg]:size-4"
        >
          {collapsed === (i18n.dir() === 'rtl') ? <PanelLeftOpen /> : <PanelLeftClose />}
        </button>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-stone-200 bg-surface px-4">
          <div className="min-w-0 truncate text-sm text-stone-500">{me?.branches.map((b) => b.nameAr).join('، ')}</div>
          <div className="flex items-center gap-2">
            <ConnectionPill />
            <Button variant="ghost" size="icon" onClick={prefs.toggleTheme} title={prefs.theme === 'dark' ? t('themeLight') : t('themeDark')}>
              {prefs.theme === 'dark' ? <Sun /> : <Moon />}
            </Button>
            <Button variant="ghost" size="sm" onClick={prefs.toggleLocale}>
              <Languages />
              {t('language')}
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
        <main className="flex-1 overflow-y-auto p-4 md:p-6">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: string; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-2xl font-semibold">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-stone-500">{subtitle}</p>}
      </div>
      {actions}
    </div>
  );
}
