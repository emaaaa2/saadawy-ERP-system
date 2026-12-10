import { useQuery } from '@tanstack/react-query';
import { ArrowRight, BarChart3, ChevronLeft, FileSpreadsheet, FileText, Printer, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { api } from '@/api';
import { useAuth } from '@/auth/auth';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { ColumnChart } from '@/components/ui/ColumnChart';
import { Card, CardContent, CardHeader, CardTitle, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { LinkRow, ListState } from '@/components/ui/states';
import { formatDateTime, type Locale } from '@/i18n';
import { download, formatDate, formatMoney, formatNumber } from '@/lib/format';
import { cn } from '@/lib/utils';

type ColumnType = 'text' | 'money' | 'int' | 'percent' | 'date' | 'datetime';
interface Column {
  key: string;
  ar: string;
  en: string;
  type: ColumnType;
  total?: boolean;
}
type Row = Record<string, string | number | null> & { _link?: string | null; _strong?: number };
interface ReportResult {
  key: string;
  ar: string;
  en: string;
  group: string;
  columns: Column[];
  chart: { type: 'bar' | 'line'; x: string; y: string } | null;
  rows: Row[];
  totals: Record<string, string | number>;
  generatedAt: string;
}
interface CatalogItem {
  key: string;
  group: string;
  ar: string;
  en: string;
  filters: ('range' | 'branch' | 'days' | 'limit')[];
}

const cairoToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
const shift = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** Quick ranges shared by the dashboard and the reports. */
export function quickRanges() {
  const today = cairoToday();
  const y = today.slice(0, 4);
  const lastMonthEnd = shift(`${today.slice(0, 7)}-01`, -1);
  return {
    today: { from: today, to: today },
    yesterday: { from: shift(today, -1), to: shift(today, -1) },
    week: { from: shift(today, -6), to: today },
    month: { from: `${today.slice(0, 7)}-01`, to: today },
    lastMonth: { from: `${lastMonthEnd.slice(0, 7)}-01`, to: lastMonthEnd },
    year: { from: `${y}-01-01`, to: today },
  } as const satisfies Record<string, { from: string; to: string }>;
}
export type RangeKey = keyof ReturnType<typeof quickRanges>;

/** Date range + branch filter bar (one row above the content). */
export function RangeBar({ from, to, branchId, onChange, extra }: { from: string; to: string; branchId: string; onChange: (v: { from: string; to: string; branchId: string }) => void; extra?: React.ReactNode }) {
  const { t } = useTranslation();
  const { me } = useAuth();
  const ranges = quickRanges();
  const active = (Object.keys(ranges) as RangeKey[]).find((k) => ranges[k].from === from && ranges[k].to === to);
  return (
    <div className="flex flex-wrap items-end gap-3">
      <div className="flex flex-wrap gap-1" role="group" aria-label={t('range.from')}>
        {(Object.keys(ranges) as RangeKey[]).map((k) => (
          <button
            key={k}
            type="button"
            aria-pressed={active === k}
            onClick={() => onChange({ ...ranges[k], branchId })}
            className={cn('rounded-full border px-3 py-1 text-xs transition-colors', active === k ? 'border-gold bg-gold text-white' : 'border-stone-300 bg-surface hover:bg-tint/40')}
          >
            {t(`range.${k}`)}
          </button>
        ))}
      </div>
      <label className="grid gap-1 text-xs text-stone-500">
        {t('range.from')}
        <Input type="date" dir="ltr" className="w-40" value={from} max={to} onChange={(e) => e.target.value && onChange({ from: e.target.value, to, branchId })} />
      </label>
      <label className="grid gap-1 text-xs text-stone-500">
        {t('range.to')}
        <Input type="date" dir="ltr" className="w-40" value={to} min={from} onChange={(e) => e.target.value && onChange({ from, to: e.target.value, branchId })} />
      </label>
      {(me?.branches.length ?? 0) > 1 && (
        <label className="grid gap-1 text-xs text-stone-500">
          {t('range.branch')}
          <Select className="w-44" value={branchId} onChange={(e) => onChange({ from, to, branchId: e.target.value })}>
            <option value="">{t('range.allBranches')}</option>
            {me?.branches.map((b) => (
              <option key={b.id} value={b.id}>
                {b.nameAr}
              </option>
            ))}
          </Select>
        </label>
      )}
      {extra}
    </div>
  );
}

const useCatalog = () => useQuery({ queryKey: ['reports-catalog'], queryFn: ({ signal }) => api.get<CatalogItem[]>('/reports', signal) });
const GROUPS = ['sales', 'inventory', 'finance', 'customers', 'purchasing', 'shipping', 'hr'];

export function ReportsCenterPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const catalog = useCatalog();
  const [q, setQ] = useState('');
  const name = (r: CatalogItem) => (locale === 'en' ? r.en : r.ar);
  const list = (catalog.data ?? []).filter((r) => !q || `${r.ar} ${r.en}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="mx-auto grid max-w-7xl grid-cols-[minmax(0,1fr)] gap-4">
      <PageHeader title={t('reports.title')} subtitle={t('reports.subtitle')} />
      <div className="relative max-w-sm">
        <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-stone-400" />
        <Input className="ps-9" autoFocus placeholder={t('reports.search')} aria-label={t('reports.search')} value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <ListState query={catalog} empty={list.length === 0} emptyHint={q ? undefined : t('reports.noReports')} />
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {GROUPS.map((g) => {
          const items = list.filter((r) => r.group === g);
          if (!items.length) return null;
          return (
            <Card key={g}>
              <CardHeader>
                <CardTitle>{t(`reports.group.${g}`)}</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-0.5 pt-0">
                {items.map((r) => (
                  <Link key={r.key} to={`/reports/${r.key}`} className="group flex items-center justify-between rounded-md px-2 py-2 text-sm hover:bg-tint/40 focus-visible:outline-2 focus-visible:outline-gold">
                    <span className="flex items-center gap-2">
                      <BarChart3 className="size-4 text-stone-400 group-hover:text-gold" />
                      {name(r)}
                    </span>
                    <ChevronLeft className="size-4 text-stone-300 ltr:rotate-180" />
                  </Link>
                ))}
              </CardContent>
            </Card>
          );
        })}
      </div>
    </div>
  );
}

function useFormatCell() {
  const { i18n } = useTranslation();
  const locale = i18n.language as Locale;
  return (c: Column, v: unknown) => {
    if (v === null || v === undefined || v === '') return '—';
    switch (c.type) {
      case 'money':
        return formatMoney(v as string, locale);
      case 'int':
        return formatNumber(v as number, locale);
      case 'percent':
        return `${formatNumber(v as string, locale)}%`;
      case 'date':
        return formatDate(String(v), locale);
      case 'datetime':
        return formatDateTime(String(v), locale);
      default:
        return String(v);
    }
  };
}

export function ReportPage() {
  const { key = '' } = useParams();
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const navigate = useNavigate();
  const { can } = useAuth();
  const catalog = useCatalog();
  const def = catalog.data?.find((r) => r.key === key);
  const [params, setParams] = useSearchParams();
  const month = quickRanges().month;
  const f = {
    from: params.get('from') ?? month.from,
    to: params.get('to') ?? month.to,
    branchId: params.get('branchId') ?? '',
    days: params.get('days') ?? '',
    limit: params.get('limit') ?? '',
  };
  const set = (patch: Partial<typeof f>) => setParams(Object.fromEntries(Object.entries({ ...f, ...patch }).filter(([, v]) => v)) as Record<string, string>, { replace: true });
  const query = new URLSearchParams(
    Object.entries({ from: def?.filters.includes('range') ? f.from : '', to: def?.filters.includes('range') ? f.to : '', branchId: f.branchId, days: f.days, limit: f.limit }).filter(([, v]) => v) as [string, string][],
  ).toString();
  const report = useQuery({ queryKey: ['report', key, query], enabled: !!def, queryFn: ({ signal }) => api.get<ReportResult>(`/reports/${key}?${query}`, signal) });
  const cell = useFormatCell();
  const r = report.data;
  const [view, setView] = useState<'table' | 'chart'>('table');
  const chartData = useMemo(() => {
    if (!r?.chart) return [];
    const rows = r.rows.filter((x) => !x._strong).map((x) => ({ x: String(x[r.chart!.x] ?? '—'), y: Number(x[r.chart!.y] ?? 0) }));
    return r.chart.x === 'date' ? rows : rows.slice(0, 20);
  }, [r]);
  const yCol = r?.columns.find((c) => c.key === r.chart?.y);
  const label = (c: Column) => (locale === 'en' ? c.en : c.ar);
  const title = def ? (locale === 'en' ? def.en : def.ar) : '';
  const exportAs = async (format: 'xlsx' | 'csv') => {
    try {
      await download(`/reports/${key}?${query}&format=${format}&locale=${locale}`, `${key}_${f.from}_${f.to}.${format}`);
    } catch {
      toast.error(t('common.error'));
    }
  };

  if (catalog.isSuccess && !def) return <ListState query={catalog} empty emptyHint={t('reports.noReports')} />;
  return (
    <div className="mx-auto grid max-w-7xl grid-cols-[minmax(0,1fr)] gap-4">
      <Link to="/reports" className="flex w-fit items-center gap-1 text-sm text-stone-500 hover:text-ink print:hidden">
        <ArrowRight className="size-4 ltr:rotate-180" />
        {t('reports.back')}
      </Link>
      <PageHeader
        title={title}
        subtitle={def?.filters.includes('range') ? t('reports.period', { from: formatDate(f.from, locale), to: formatDate(f.to, locale) }) : undefined}
        actions={
          <div className="flex flex-wrap gap-2 print:hidden">
            {can('data.export') && (
              <>
                <Button variant="outline" onClick={() => void exportAs('xlsx')} disabled={!r}>
                  <FileSpreadsheet />
                  {t('reports.excel')}
                </Button>
                <Button variant="outline" onClick={() => void exportAs('csv')} disabled={!r}>
                  <FileText />
                  {t('reports.csv')}
                </Button>
              </>
            )}
            <Button variant="outline" onClick={() => window.print()} disabled={!r}>
              <Printer />
              {t('reports.print')}
            </Button>
          </div>
        }
      />
      {def && def.filters.length > 0 && (
        <Card className="print:hidden">
          <CardContent className="pt-4">
            {def.filters.includes('range') ? (
              <RangeBar
                from={f.from}
                to={f.to}
                branchId={f.branchId}
                onChange={(v) => set(v)}
                extra={<ExtraFilters def={def} f={f} set={set} />}
              />
            ) : (
              <div className="flex flex-wrap items-end gap-3">
                <RangeBranchOnly branchId={f.branchId} onChange={(branchId) => set({ branchId })} />
                <ExtraFilters def={def} f={f} set={set} />
              </div>
            )}
          </CardContent>
        </Card>
      )}
      <Card>
        {r?.chart && chartData.length > 0 && (
          <div className="flex gap-1 border-b border-stone-200 p-2 print:hidden" role="tablist">
            {(['table', 'chart'] as const).map((v) => (
              <button key={v} role="tab" aria-selected={view === v} onClick={() => setView(v)} className={cn('rounded-md px-3 py-1 text-sm', view === v ? 'bg-tint/60 font-medium' : 'text-stone-500 hover:text-ink')}>
                {t(`reports.${v}`)}
              </button>
            ))}
          </div>
        )}
        {r && view === 'chart' && r.chart && yCol && (
          <div className="p-4">
            <ColumnChart
              label={`${title} — ${label(yCol)}`}
              data={chartData}
              format={(v) => (yCol.type === 'money' ? formatMoney(v, locale) : formatNumber(v, locale))}
              formatX={r.chart.x === 'date' ? (x) => new Date(`${x}T12:00:00Z`).toLocaleDateString(locale === 'en' ? 'en-GB' : 'ar-EG', { day: 'numeric', month: 'short' }) : (x) => (x.length > 14 ? `${x.slice(0, 13)}…` : x)}
            />
          </div>
        )}
        {r && view === 'table' && (
          <Table>
            <thead>
              <Tr className="hover:bg-transparent">
                {r.columns.map((c) => (
                  <Th key={c.key} className={cn('whitespace-nowrap', ['money', 'int', 'percent'].includes(c.type) && 'text-end')}>
                    {label(c)}
                  </Th>
                ))}
              </Tr>
            </thead>
            <tbody>
              {r.rows.map((row, n) => {
                const cells = r.columns.map((c) => (
                  <Td key={c.key} className={cn(['money', 'int', 'percent'].includes(c.type) && 'text-end tabular', ['date', 'datetime'].includes(c.type) && 'whitespace-nowrap', c.type === 'text' && (String(row[c.key] ?? '').length > 30 ? 'min-w-48' : 'whitespace-nowrap'), row._strong && 'font-semibold', c.type === 'money' && Number(row[c.key]) < 0 && 'text-red-700')}>
                    {cell(c, row[c.key])}
                  </Td>
                ));
                return row._link ? (
                  <LinkRow key={n} label={String(row[r.columns[0]!.key] ?? '')} onOpen={() => navigate(row._link!)}>
                    {cells}
                  </LinkRow>
                ) : (
                  <Tr key={n} className={cn(row._strong && 'bg-tint/30')}>
                    {cells}
                  </Tr>
                );
              })}
            </tbody>
            {Object.keys(r.totals).length > 0 && r.rows.length > 0 && (
              <tfoot>
                <Tr className="bg-tint/40 font-semibold hover:bg-tint/40">
                  {r.columns.map((c, n) => (
                    <Td key={c.key} className={cn(['money', 'int', 'percent'].includes(c.type) && 'text-end tabular')}>
                      {c.key in r.totals ? cell(c, r.totals[c.key]) : n === 0 ? t('reports.total') : ''}
                    </Td>
                  ))}
                </Tr>
              </tfoot>
            )}
          </Table>
        )}
        <ListState query={{ ...report, isLoading: report.isLoading || catalog.isLoading }} empty={!!r && r.rows.length === 0} emptyHint={t('reports.emptyHint')} />
        {r && r.rows.length > 0 && (
          <div className="flex justify-between border-t border-stone-100 px-4 py-2 text-xs text-stone-500">
            <span>{t('reports.rows', { n: r.rows.length })}</span>
            <span>{t('reports.generated', { at: formatDateTime(r.generatedAt, locale) })}</span>
          </div>
        )}
      </Card>
    </div>
  );
}

function RangeBranchOnly({ branchId, onChange }: { branchId: string; onChange: (id: string) => void }) {
  const { t } = useTranslation();
  const { me } = useAuth();
  if ((me?.branches.length ?? 0) < 2) return null;
  return (
    <label className="grid gap-1 text-xs text-stone-500">
      {t('range.branch')}
      <Select className="w-44" value={branchId} onChange={(e) => onChange(e.target.value)}>
        <option value="">{t('range.allBranches')}</option>
        {me?.branches.map((b) => (
          <option key={b.id} value={b.id}>
            {b.nameAr}
          </option>
        ))}
      </Select>
    </label>
  );
}

function ExtraFilters({ def, f, set }: { def: CatalogItem; f: { days: string; limit: string }; set: (p: { days?: string; limit?: string }) => void }) {
  const { t } = useTranslation();
  return (
    <>
      {def.filters.includes('days') && (
        <label className="grid gap-1 text-xs text-stone-500">
          {t('range.days')}
          <Input dir="ltr" inputMode="numeric" className="w-24" placeholder={def.key === 'inventory.expiring' || def.key === 'customers.inactive' ? '60' : '90'} value={f.days} onChange={(e) => set({ days: e.target.value.replace(/\D/g, '') })} />
        </label>
      )}
      {def.filters.includes('limit') && (
        <label className="grid gap-1 text-xs text-stone-500">
          {t('range.limit')}
          <Select className="w-28" value={f.limit || '500'} onChange={(e) => set({ limit: e.target.value })}>
            {['20', '50', '100', '500', '5000'].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </Select>
        </label>
      )}
    </>
  );
}
