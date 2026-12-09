import { useQuery } from '@tanstack/react-query';
import { ArrowDownRight, ArrowUpRight, ChevronLeft } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { api } from '@/api';
import { useAuth } from '@/auth/auth';
import { PageHeader, StatusDot, useHealth } from '@/components/Layout';
import { ColumnChart } from '@/components/ui/ColumnChart';
import { Badge, Card, CardContent, CardHeader, CardTitle } from '@/components/ui/primitives';
import { ListState } from '@/components/ui/states';
import { formatDateTime, type Locale } from '@/i18n';
import { formatMoney, formatNumber } from '@/lib/format';
import { cn } from '@/lib/utils';
import { quickRanges, RangeBar } from '@/reports/ReportsPages';

interface SalesBlock {
  netSales: string;
  sales: string;
  returns: string;
  discounts: string;
  invoices: number;
  cost?: string;
  profit?: string;
}
interface Dashboard {
  from: string;
  to: string;
  sales?: SalesBlock & { avgTicket: string; previous: SalesBlock };
  series?: { date: string; netSales: string; invoices: number }[];
  topProducts?: { name: string; qty: number; netSales: string; link: string | null }[];
  paymentMethods?: { name: string; net: string }[];
  cash?: { total: string };
  expenses?: { approved: string; pending: number };
  inventory?: { lowStock: number; value?: string; units?: number; lowItems: { name: string; available: number; minStock: number; _link: string }[] };
  shipping?: { open: number; withCarrier: number; codPending: string };
  payables?: string;
  salariesPayable?: string;
  shiftsToApprove?: number;
}

/** Change vs the previous period as a signed percentage; null when there is nothing to compare. */
const change = (now: string | number, before: string | number) => (Number(before) === 0 ? null : ((Number(now) - Number(before)) / Math.abs(Number(before))) * 100);

function Kpi({ label, value, delta, hint, to, tone }: { label: string; value: string; delta?: number | null; hint?: string; to?: string; tone?: 'warn' }) {
  const { t } = useTranslation();
  const body = (
    <CardContent className="grid gap-1 pt-5">
      <span className="text-xs text-stone-500">{label}</span>
      <span className={cn('text-2xl font-semibold tabular', tone === 'warn' && 'text-amber-700')}>{value}</span>
      {delta !== undefined && (
        <span className="flex items-center gap-1 text-xs text-stone-500">
          {delta === null ? (
            t('dash.noPrevious')
          ) : (
            <>
              <span className={cn('flex items-center font-medium', delta >= 0 ? 'text-olive dark:text-sage' : 'text-red-700')}>
                {delta >= 0 ? <ArrowUpRight className="size-3.5" /> : <ArrowDownRight className="size-3.5" />}
                {Math.abs(delta).toFixed(1)}%
              </span>
              {t('dash.vsPrevious')}
            </>
          )}
        </span>
      )}
      {hint && <span className="text-xs text-stone-500">{hint}</span>}
    </CardContent>
  );
  return <Card className={cn(to && 'transition-colors hover:border-gold')}>{to ? <Link to={to} className="block focus-visible:outline-2 focus-visible:outline-gold">{body}</Link> : body}</Card>;
}

export function HomePage() {
  const { t, i18n } = useTranslation();
  const { me, can } = useAuth();
  const locale = i18n.language as Locale;
  const [r, setR] = useState<{ from: string; to: string; branchId: string }>({ ...quickRanges().month, branchId: '' });
  const q = new URLSearchParams(Object.entries(r).filter(([, v]) => v) as [string, string][]).toString();
  const dash = useQuery({ queryKey: ['dashboard', q], queryFn: ({ signal }) => api.get<Dashboard>(`/dashboard?${q}`, signal), refetchInterval: 60_000 });
  const d = dash.data;
  const money = (v: string | number | undefined) => formatMoney(v ?? 0, locale);
  const s = d?.sales;
  const range = `from=${r.from}&to=${r.to}${r.branchId ? `&branchId=${r.branchId}` : ''}`;
  const hasOps = d && (d.cash || d.expenses || d.inventory || d.shipping || d.payables !== undefined || d.salariesPayable !== undefined || d.shiftsToApprove !== undefined);

  return (
    <div className="mx-auto grid max-w-7xl grid-cols-[minmax(0,1fr)] gap-4">
      <PageHeader title={t('home.welcome', { name: me?.user.displayName })} subtitle={s || hasOps ? t('dash.subtitle') : undefined} />
      {(s || can('reports.view')) && (
        <Card>
          <CardContent className="pt-4">
            <RangeBar from={r.from} to={r.to} branchId={r.branchId} onChange={setR} />
          </CardContent>
        </Card>
      )}
      {dash.isLoading || dash.isError ? <ListState query={dash} empty={false} /> : null}

      {s && (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <Kpi label={t('dash.netSales')} value={money(s.netSales)} delta={change(s.netSales, s.previous.netSales)} to={`/reports/sales.daily?${range}`} />
          <Kpi label={t('dash.invoices')} value={formatNumber(s.invoices, locale)} delta={change(s.invoices, s.previous.invoices)} hint={`${t('dash.avgTicket')}: ${money(s.avgTicket)}`} to={`/reports/sales.invoices?${range}`} />
          {s.profit !== undefined ? (
            <Kpi
              label={t('dash.profit')}
              value={money(s.profit)}
              delta={change(s.profit, s.previous.profit ?? 0)}
              hint={Number(s.netSales) ? t('dash.margin', { p: ((Number(s.profit) / Number(s.netSales)) * 100).toFixed(1) }) : undefined}
              to={`/reports/sales.byProduct?${range}`}
            />
          ) : (
            <Kpi label={t('dash.discounts')} value={money(s.discounts)} to={`/reports/sales.discounts?${range}`} />
          )}
          <Kpi label={t('dash.returns')} value={money(s.returns)} delta={change(s.returns, s.previous.returns)} to={`/reports/sales.returns?${range}`} />
        </div>
      )}

      {s && d?.series && (
        <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_22rem]">
          <Card>
            <CardHeader className="flex-row items-center justify-between">
              <CardTitle>{t('dash.salesByDay')}</CardTitle>
              <Link to={`/reports/sales.daily?${range}`} className="flex items-center gap-1 text-xs text-stone-500 hover:text-ink">
                {t('dash.openReport')}
                <ChevronLeft className="size-3.5 ltr:rotate-180" />
              </Link>
            </CardHeader>
            <CardContent>
              {d.series.some((x) => Number(x.netSales) !== 0) ? (
                <ColumnChart
                  label={t('dash.salesByDay')}
                  data={d.series.map((x) => ({ x: x.date, y: Number(x.netSales) }))}
                  format={(v) => money(v)}
                  formatX={(x) => new Date(`${x}T12:00:00Z`).toLocaleDateString(locale === 'en' ? 'en-GB' : 'ar-EG', { day: 'numeric', month: 'short' })}
                />
              ) : (
                <p className="py-10 text-center text-sm text-stone-500">{t('dash.emptySales')}</p>
              )}
            </CardContent>
          </Card>
          <div className="grid content-start gap-4">
            <Card>
              <CardHeader>
                <CardTitle>{t('dash.topProducts')}</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-2 pt-0 text-sm">
                {d.topProducts?.length ? (
                  d.topProducts.map((p, n) => (
                    <Link key={n} to={p.link ?? '#'} className="flex items-center justify-between gap-3 rounded-md px-1 py-1 hover:bg-tint/30">
                      <span className="truncate">
                        <span className="me-2 text-stone-400 tabular">{n + 1}</span>
                        {p.name}
                      </span>
                      <span className="shrink-0 tabular text-stone-600">{money(p.netSales)}</span>
                    </Link>
                  ))
                ) : (
                  <span className="text-stone-500">{t('dash.emptySales')}</span>
                )}
              </CardContent>
            </Card>
            {!!d.paymentMethods?.length && (
              <Card>
                <CardHeader>
                  <CardTitle>{t('dash.paymentMethods')}</CardTitle>
                </CardHeader>
                <CardContent className="grid gap-2 pt-0 text-sm">
                  {(() => {
                    const all = d.paymentMethods.reduce((x, p) => x + Number(p.net), 0) || 1;
                    return d.paymentMethods.map((p) => (
                      <div key={p.name} className="grid gap-1">
                        <div className="flex justify-between">
                          <span>{p.name}</span>
                          <span className="tabular text-stone-600">{money(p.net)}</span>
                        </div>
                        <div className="h-1.5 rounded-full bg-stone-100">
                          <div className="h-1.5 rounded-full bg-gold" style={{ width: `${Math.max(2, (Number(p.net) / all) * 100)}%` }} />
                        </div>
                      </div>
                    ));
                  })()}
                </CardContent>
              </Card>
            )}
          </div>
        </div>
      )}

      {hasOps && (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {d.cash && <Kpi label={t('dash.cash')} value={money(d.cash.total)} to="/cash" />}
          {d.expenses && <Kpi label={t('dash.expenses')} value={money(d.expenses.approved)} hint={d.expenses.pending ? t('dash.pendingExpenses', { n: d.expenses.pending }) : undefined} to="/expenses" />}
          {d.inventory?.value !== undefined && <Kpi label={t('dash.stockValue')} value={money(d.inventory.value)} hint={t('dash.units', { n: formatNumber(d.inventory.units ?? 0, locale) })} to="/reports/inventory.valuation" />}
          {d.inventory && <Kpi label={t('dash.lowStock')} value={formatNumber(d.inventory.lowStock, locale)} tone={d.inventory.lowStock ? 'warn' : undefined} to="/reports/inventory.lowStock" />}
          {d.shipping && <Kpi label={t('dash.openOrders')} value={formatNumber(d.shipping.open, locale)} hint={`${t('dash.withCarrier')}: ${formatNumber(d.shipping.withCarrier, locale)}`} to="/orders" />}
          {d.shipping && <Kpi label={t('dash.codPending')} value={money(d.shipping.codPending)} to="/carriers" />}
          {d.payables !== undefined && <Kpi label={t('dash.payables')} value={money(d.payables)} to="/reports/suppliers.balances" />}
          {d.salariesPayable !== undefined && <Kpi label={t('dash.salariesPayable')} value={money(d.salariesPayable)} to="/payroll" />}
          {d.shiftsToApprove !== undefined && <Kpi label={t('dash.shiftsToApprove')} value={formatNumber(d.shiftsToApprove, locale)} tone={d.shiftsToApprove ? 'warn' : undefined} to="/shifts" />}
        </div>
      )}

      {d && !s && !hasOps && <p className="text-sm text-stone-500">{t('dash.noBlocks')}</p>}
      <SystemStatus />
    </div>
  );
}

function SystemStatus() {
  const { t, i18n } = useTranslation();
  const { me } = useAuth();
  const health = useHealth();
  const locale = i18n.language as Locale;
  const serverOk = health.isSuccess;
  const dbOk = health.data?.database === 'up';
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('dash.systemStatus')}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
        <span className="flex items-center gap-2">
          <StatusDot ok={serverOk} pending={health.isPending} />
          {t('server')}: {health.isPending ? t('checking') : serverOk ? t('online') : t('offline')}
        </span>
        <span className="flex items-center gap-2">
          <StatusDot ok={dbOk} pending={health.isPending} />
          {t('database')}: {health.isPending ? t('checking') : dbOk ? t('online') : t('offline')}
        </span>
        <span className="text-stone-500">
          {t('serverTime')}: {health.data ? formatDateTime(health.data.serverTime, locale) : '—'}
        </span>
        <span className="flex flex-wrap gap-1.5">
          {me?.roles.map((r) => (
            <Badge key={r.id}>{locale === 'ar' ? r.nameAr : r.nameEn}</Badge>
          ))}
        </span>
      </CardContent>
    </Card>
  );
}
