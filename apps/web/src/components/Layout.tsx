import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { useQuery } from '@tanstack/react-query';
import {
  ChevronDown,
  KeyRound,
  Barcode,
  Boxes,
  Landmark,
  Wallet,
  PackageCheck,
  Contact,
  BookOpen,
  ShoppingCart,
  FileText,
  Clock,
  Truck,
  ReceiptText,
  ClipboardCheck,
  FolderTree,
  LayoutDashboard,
  Package,
  Languages,
  Menu,
  X,
  LogOut,
  Moon,
  MonitorSmartphone,
  PanelLeftClose,
  PanelLeftOpen,
  ScrollText,
  ShieldCheck,
  Sun,
  Users,
  IdCard,
  CalendarCheck,
  Banknote,
  BarChart3,
  Settings,
  Bell,
  RefreshCw,
  DatabaseBackup,
} from 'lucide-react';
import { Suspense, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { api, type HealthResponse } from '@/api';
import { useAuth } from '@/auth/auth';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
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

  const main: NavItem[] = [
    { to: '/', label: t('nav.home'), icon: <LayoutDashboard /> },
    { to: '/reports', label: t('nav.reports'), icon: <BarChart3 />, permission: 'reports.view' },
  ].filter((i) => !i.permission || can(i.permission));
  const sales: NavItem[] = [
    { to: '/pos', label: t('nav.pos'), icon: <ShoppingCart />, permission: 'sales.invoice.create' },
    { to: '/invoices', label: t('nav.invoices'), icon: <FileText />, permission: 'sales.invoice.view' },
    { to: '/shifts', label: t('nav.shifts'), icon: <Clock />, permission: 'shifts.manage' },
  ].filter((i) => !i.permission || can(i.permission));
  const shipping: NavItem[] = [
    { to: '/orders', label: t('nav.orders'), icon: <PackageCheck />, permission: 'shipping.manage' },
    { to: '/customers', label: t('nav.customers'), icon: <Contact />, permission: 'customers.manage' },
    { to: '/carriers', label: t('nav.carriers'), icon: <Truck />, permission: 'shipping.manage' },
  ].filter((i) => !i.permission || can(i.permission));
  const catalog: NavItem[] = [
    { to: '/products', label: t('nav.products'), icon: <Package />, permission: 'products.view' },
    { to: '/taxonomy', label: t('nav.taxonomy'), icon: <FolderTree />, permission: 'products.view' },
    { to: '/barcodes', label: t('nav.barcodes'), icon: <Barcode />, permission: 'barcodes.print' },
    { to: '/inventory', label: t('nav.inventory'), icon: <Boxes />, permission: 'inventory.view' },
    { to: '/stocktakes', label: t('nav.stocktake'), icon: <ClipboardCheck />, permission: 'stocktake.count' },
  ].filter((i) => !i.permission || can(i.permission));
  const purchasing: NavItem[] = [
    { to: '/suppliers', label: t('nav.suppliers'), icon: <Truck />, permission: 'purchases.manage' },
    { to: '/purchases', label: t('nav.purchases'), icon: <ReceiptText />, permission: 'purchases.manage' },
  ].filter((i) => !i.permission || can(i.permission));
  const finance: NavItem[] = [
    { to: '/cash', label: t('nav.cash'), icon: <Landmark />, permission: 'finance.accounts.manage' },
    { to: '/expenses', label: t('nav.expenses'), icon: <Wallet />, permission: 'finance.expenses.create' },
    { to: '/ledger', label: t('nav.ledger'), icon: <BookOpen />, permission: 'finance.ledger.view' },
  ].filter((i) => !i.permission || can(i.permission));
  const hr: NavItem[] = [
    { to: '/employees', label: t('nav.employees'), icon: <IdCard />, permission: 'hr.employees.manage' },
    { to: '/attendance', label: t('nav.attendance'), icon: <CalendarCheck />, permission: 'hr.employees.manage' },
    { to: '/payroll', label: t('nav.payroll'), icon: <Banknote />, permission: 'hr.payroll.manage' },
  ].filter((i) => !i.permission || can(i.permission));
  const admin: NavItem[] = [
    { to: '/users', label: t('nav.users'), icon: <Users />, permission: 'users.manage' },
    { to: '/roles', label: t('nav.roles'), icon: <ShieldCheck />, permission: 'users.manage' },
    { to: '/audit', label: t('nav.audit'), icon: <ScrollText />, permission: 'audit.view' },
    { to: '/sync', label: t('nav.sync'), icon: <RefreshCw />, permission: 'sync.manage' },
    { to: '/backups', label: t('nav.backups'), icon: <DatabaseBackup />, permission: 'backup.manage' },
    { to: '/settings', label: t('nav.settings'), icon: <Settings />, permission: 'settings.manage' },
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
      {drawer && <div className="fixed inset-0 z-40 bg-black/40 md:hidden" onClick={() => setDrawer(false)} aria-hidden />}
      <aside
        className={cn(
          'shrink-0 flex-col bg-[#2f3d35] text-beige transition-[width] duration-200 dark:bg-surface dark:border-e dark:border-stone-200',
          drawer ? 'fixed inset-y-0 start-0 z-50 flex w-64 max-w-[85vw] shadow-xl' : 'hidden md:flex',
          collapsed ? 'w-16' : 'md:w-60',
        )}
      >
        {drawer && (
          <button onClick={() => setDrawer(false)} title={t('common.close')} aria-label={t('common.close')} className="absolute end-2 top-2 rounded-md p-1.5 text-beige/70 hover:text-beige md:hidden [&_svg]:size-5">
            <X />
          </button>
        )}
        {/* Brand: same logo files as the Saadawy Store website (beige on the dark sidebar). */}
        <div className={cn('flex items-center justify-center border-b border-white/10', collapsed ? 'h-14 px-0' : 'h-24 px-4')}>
          {collapsed ? (
            <img src="/brand/logo-icon-beige.svg" alt={t('appName')} className="size-9" />
          ) : (
            <img src="/brand/logo-trimmed-beige.svg" alt={t('appName')} className="h-16 w-auto" />
          )}
        </div>
        <nav className="flex flex-1 flex-col gap-1 overflow-y-auto p-2">
          {main.map(renderItem)}
          {sales.length > 0 && (
            <>
              {!collapsed && <p className="mt-4 px-3 pb-1 text-[11px] font-medium uppercase tracking-wider text-beige/50">{t('nav.sales')}</p>}
              {collapsed && <div className="my-2 border-t border-white/10" />}
              {sales.map(renderItem)}
            </>
          )}
          {shipping.length > 0 && (
            <>
              {!collapsed && <p className="mt-4 px-3 pb-1 text-[11px] font-medium uppercase tracking-wider text-beige/50">{t('nav.shipping')}</p>}
              {collapsed && <div className="my-2 border-t border-white/10" />}
              {shipping.map(renderItem)}
            </>
          )}
          {catalog.length > 0 && (
            <>
              {!collapsed && <p className="mt-4 px-3 pb-1 text-[11px] font-medium uppercase tracking-wider text-beige/50">{t('nav.catalog')}</p>}
              {collapsed && <div className="my-2 border-t border-white/10" />}
              {catalog.map(renderItem)}
            </>
          )}
          {purchasing.length > 0 && (
            <>
              {!collapsed && <p className="mt-4 px-3 pb-1 text-[11px] font-medium uppercase tracking-wider text-beige/50">{t('nav.purchasing')}</p>}
              {collapsed && <div className="my-2 border-t border-white/10" />}
              {purchasing.map(renderItem)}
            </>
          )}
          {finance.length > 0 && (
            <>
              {!collapsed && <p className="mt-4 px-3 pb-1 text-[11px] font-medium uppercase tracking-wider text-beige/50">{t('nav.finance')}</p>}
              {collapsed && <div className="my-2 border-t border-white/10" />}
              {finance.map(renderItem)}
            </>
          )}
          {hr.length > 0 && (
            <>
              {!collapsed && <p className="mt-4 px-3 pb-1 text-[11px] font-medium uppercase tracking-wider text-beige/50">{t('nav.hr')}</p>}
              {collapsed && <div className="my-2 border-t border-white/10" />}
              {hr.map(renderItem)}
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
        <main className="min-w-0 flex-1 overflow-y-auto p-3 sm:p-4 md:p-6">
          <Suspense fallback={<div className="grid h-40 place-items-center text-sm text-stone-500">{t('common.loading')}</div>}>
            <Outlet />
          </Suspense>
        </main>
      </div>
    </div>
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
