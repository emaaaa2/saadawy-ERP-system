import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Lock, LockOpen, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { Fragment, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import type { Page } from '@/catalog/types';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import type { Locale } from '@/i18n';
import { formatDate, formatMoney } from '@/lib/format';
import { useSuppliers } from '@/purchasing/types';
import { cn } from '@/lib/utils';

type AccType = 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE';
interface ChartRow {
  id: string;
  code: string;
  nameAr: string;
  nameEn: string | null;
  type: AccType;
  parentId: string | null;
  isSystem: boolean;
  isGroup: boolean;
  isCash: boolean;
  debit: string;
  credit: string;
  balance: string;
}
interface Entry {
  id: string;
  number: string;
  entryDate: string;
  refType: string;
  memo: string | null;
  total: string;
  createdByName: string | null;
  reversesId: string | null;
  reversedBy: { id: string; number: string } | null;
  lines: { id: string; debit: string; credit: string; memo: string | null; ledgerAccount: { code: string; nameAr: string; nameEn: string | null } }[];
}

/** Accounts that only move through their own documents (mirrors the server's protected list). */
const PROTECTED = new Set(['1200', '1210', '2300']);
/** Cash & bank sub-accounts come only from the treasury page. */
const CASH_GROUP = '1100';
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });

const useChart = () => useQuery({ queryKey: ['ledger-chart'], queryFn: ({ signal }) => api.get<ChartRow[]>('/ledger/accounts', signal) });

export function LedgerPage() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const tabs = [
    { key: 'chart', show: true },
    { key: 'entries', show: true },
    { key: 'manual', show: can('finance.accounts.manage') },
    { key: 'trialBalance', show: true },
    { key: 'incomeStatement', show: can('reports.view_profit') },
    { key: 'balanceSheet', show: can('reports.view_profit') },
    { key: 'periods', show: true },
  ] as const;
  const [tab, setTab] = useState<(typeof tabs)[number]['key']>('chart');
  return (
    <div className="mx-auto grid max-w-7xl gap-4">
      <PageHeader title={t('ledger.title')} subtitle={t('ledger.subtitle')} />
      <div className="flex flex-wrap gap-1 border-b border-stone-200">
        {tabs
          .filter((x) => x.show)
          .map((x) => (
            <button key={x.key} onClick={() => setTab(x.key)} className={cn('-mb-px shrink-0 whitespace-nowrap border-b-2 px-4 py-2 text-sm', tab === x.key ? 'border-gold font-semibold' : 'border-transparent text-stone-500 hover:text-ink')}>
              {t(`ledger.${x.key}`)}
            </button>
          ))}
      </div>
      {tab === 'chart' && <ChartTab />}
      {tab === 'entries' && <EntriesTab />}
      {tab === 'manual' && <ManualTab onPosted={() => setTab('entries')} />}
      {tab === 'trialBalance' && <TrialBalanceTab />}
      {tab === 'incomeStatement' && <IncomeTab />}
      {tab === 'balanceSheet' && <BalanceSheetTab />}
      {tab === 'periods' && <PeriodsTab />}
    </div>
  );
}

function ChartTab() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const { can } = useAuth();
  const chart = useChart();
  const [parent, setParent] = useState<ChartRow | null>(null);
  const depth = useMemo(() => {
    const byId = new Map((chart.data ?? []).map((a) => [a.id, a]));
    const d = (a: ChartRow): number => (a.parentId && byId.has(a.parentId) ? 1 + d(byId.get(a.parentId)!) : 0);
    return new Map((chart.data ?? []).map((a) => [a.id, d(a)]));
  }, [chart.data]);
  return (
    <Card>
      <Table>
        <thead>
          <Tr className="hover:bg-transparent">
            <Th>{t('ledger.code')}</Th>
            <Th>{t('ledger.account')}</Th>
            <Th>{t('ledger.type')}</Th>
            <Th>{t('ledger.debit')}</Th>
            <Th>{t('ledger.credit')}</Th>
            <Th>{t('ledger.balance')}</Th>
            <Th />
          </Tr>
        </thead>
        <tbody>
          {chart.data?.map((a) => (
            <Tr key={a.id} className={a.isGroup ? 'bg-stone-50 dark:bg-stone-900/40' : ''}>
              <Td className="tabular text-stone-500">{a.code}</Td>
              <Td className={a.isGroup ? 'font-semibold' : ''} style={{ paddingInlineStart: `${0.75 + (depth.get(a.id) ?? 0) * 1.25}rem` }}>
                {locale === 'en' && a.nameEn ? a.nameEn : a.nameAr}
              </Td>
              <Td className="text-xs text-stone-500">{t(`ledger.${a.type}`)}</Td>
              <Td className="tabular">{Number(a.debit) ? formatMoney(a.debit, locale) : ''}</Td>
              <Td className="tabular">{Number(a.credit) ? formatMoney(a.credit, locale) : ''}</Td>
              <Td className={cn('tabular', a.isGroup && 'font-semibold', Number(a.balance) < 0 && 'text-red-700')}>{formatMoney(a.balance, locale)}</Td>
              <Td className="text-end">
                {can('finance.accounts.manage') && !a.isCash && !PROTECTED.has(a.code) && a.code !== CASH_GROUP && (
                  <Button size="sm" variant="ghost" onClick={() => setParent(a)}>
                    <Plus />
                    {t('ledger.addSub')}
                  </Button>
                )}
              </Td>
            </Tr>
          ))}
        </tbody>
      </Table>
      {parent && <SubAccountDialog parent={parent} onClose={() => setParent(null)} />}
    </Card>
  );
}

function SubAccountDialog({ parent, onClose }: { parent: ChartRow; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [nameAr, setNameAr] = useState('');
  const save = useMutation({
    mutationFn: () => api.post('/ledger/accounts', { parentId: parent.id, nameAr }),
    onSuccess: () => {
      toast.success(t('common.saved'));
      void qc.invalidateQueries({ queryKey: ['ledger-chart'] });
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{t('ledger.subTitle', { name: `${parent.code} ${parent.nameAr}` })}</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Field label={t('ledger.account')}>
            <Input autoFocus value={nameAr} onChange={(e) => setNameAr(e.target.value)} required />
          </Field>
          <DialogFooter>
            <Button type="submit" disabled={save.isPending}>
              {t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function EntriesTab() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const { can } = useAuth();
  const chart = useChart();
  const [f, setF] = useState({ accountId: '', refType: '', from: '', to: '' });
  const [reversing, setReversing] = useState<Entry | null>(null);
  const params = new URLSearchParams(Object.entries({ ...f, pageSize: '100' }).filter(([, v]) => v) as [string, string][]);
  const q = useQuery({ queryKey: ['ledger-entries', f], queryFn: ({ signal }) => api.get<Page<Entry>>(`/ledger/entries?${params}`, signal) });
  const refTypes = Object.keys(t('ledger.ref', { returnObjects: true }) as Record<string, string>);
  return (
    <Card>
      <div className="flex flex-wrap items-end gap-3 border-b border-stone-200 p-3">
        <Select className="w-64" value={f.accountId} onChange={(e) => setF({ ...f, accountId: e.target.value })}>
          <option value="">{t('ledger.account')}</option>
          {chart.data
            ?.filter((a) => !a.isGroup)
            .map((a) => (
              <option key={a.id} value={a.id}>
                {a.code} {a.nameAr}
              </option>
            ))}
        </Select>
        <Select className="w-44" value={f.refType} onChange={(e) => setF({ ...f, refType: e.target.value })}>
          <option value="">{t('ledger.source')}</option>
          {refTypes.map((r) => (
            <option key={r} value={r}>
              {t(`ledger.ref.${r}` as never)}
            </option>
          ))}
        </Select>
        <Input type="date" dir="ltr" className="w-40" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} title={t('ledger.from')} />
        <Input type="date" dir="ltr" className="w-40" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} title={t('ledger.to')} />
      </div>
      <Table>
        <thead>
          <Tr className="hover:bg-transparent">
            <Th>{t('ledger.number')}</Th>
            <Th>{t('ledger.date')}</Th>
            <Th>{t('ledger.account')}</Th>
            <Th>{t('ledger.debit')}</Th>
            <Th>{t('ledger.credit')}</Th>
          </Tr>
        </thead>
        <tbody>
          {q.data?.items.map((e) => (
            <Fragment key={e.id}>
              <Tr className="bg-stone-50 hover:bg-stone-50 dark:bg-stone-900/40">
                <Td dir="ltr" className="whitespace-nowrap text-start font-medium tabular">{e.number}</Td>
                <Td className="whitespace-nowrap tabular">{formatDate(e.entryDate, locale)}</Td>
                <Td colSpan={2}>
                  <Badge tone="muted">{t(`ledger.ref.${e.refType}` as never, { defaultValue: e.refType })}</Badge> <span className="text-sm">{e.memo}</span>
                  {e.reversedBy && (
                    <Badge tone="danger" className="ms-2">
                      {t('ledger.reversedBy')} {e.reversedBy.number}
                    </Badge>
                  )}
                  <span className="ms-2 text-xs text-stone-500">{e.createdByName}</span>
                </Td>
                <Td className="text-end">
                  {can('finance.accounts.manage') && e.refType === 'MANUAL' && !e.reversedBy && !e.reversesId && (
                    <Button size="sm" variant="ghost" onClick={() => setReversing(e)}>
                      <RotateCcw />
                      {t('ledger.reverse')}
                    </Button>
                  )}
                </Td>
              </Tr>
              {e.lines.map((l) => (
                <Tr key={l.id}>
                  <Td />
                  <Td />
                  <Td className={cn('text-sm', Number(l.credit) > 0 && 'ps-8')}>
                    <span className="tabular text-stone-500">{l.ledgerAccount.code}</span> {locale === 'en' && l.ledgerAccount.nameEn ? l.ledgerAccount.nameEn : l.ledgerAccount.nameAr}
                  </Td>
                  <Td className="tabular">{Number(l.debit) ? formatMoney(l.debit, locale) : ''}</Td>
                  <Td className="tabular">{Number(l.credit) ? formatMoney(l.credit, locale) : ''}</Td>
                </Tr>
              ))}
            </Fragment>
          ))}
        </tbody>
      </Table>
      {q.data?.items.length === 0 && <p className="p-6 text-center text-sm text-stone-500">{t('common.none')}</p>}
      {reversing && <ReverseDialog entry={reversing} onClose={() => setReversing(null)} />}
    </Card>
  );
}

function ReverseDialog({ entry, onClose }: { entry: Entry; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [reason, setReason] = useState('');
  const save = useMutation({
    mutationFn: () => api.post<{ number: string }>(`/ledger/entries/${entry.id}/reverse`, { reason }),
    onSuccess: (r) => {
      toast.success(t('ledger.posted', { number: r.number }));
      void qc.invalidateQueries({ queryKey: ['ledger-entries'] });
      void qc.invalidateQueries({ queryKey: ['ledger-chart'] });
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>
            {t('ledger.reverse')} — {entry.number}
          </DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Field label={t('ledger.reverseReason')}>
            <Input autoFocus value={reason} onChange={(e) => setReason(e.target.value)} required minLength={3} />
          </Field>
          <DialogFooter>
            <Button type="submit" variant="destructive" disabled={save.isPending}>
              {t('ledger.reverse')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

interface Line {
  key: number;
  ledgerAccountId: string;
  debit: string;
  credit: string;
  supplierId: string;
}

function ManualTab({ onPosted }: { onPosted: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const chart = useChart();
  const suppliers = useSuppliers();
  const blank = (key: number): Line => ({ key, ledgerAccountId: '', debit: '', credit: '', supplierId: '' });
  const [date, setDate] = useState(today());
  const [memo, setMemo] = useState('');
  const [lines, setLines] = useState<Line[]>([blank(1), blank(2)]);
  const postable = (chart.data ?? []).filter((a) => !a.isGroup && !a.isCash && !PROTECTED.has(a.code));
  const codeOf = new Map((chart.data ?? []).map((a) => [a.id, a.code]));
  const cents = (s: string) => Math.round((Number(s) || 0) * 100);
  const dr = lines.reduce((s, l) => s + cents(l.debit), 0);
  const cr = lines.reduce((s, l) => s + cents(l.credit), 0);
  const set = (key: number, patch: Partial<Line>) => setLines(lines.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const save = useMutation({
    mutationFn: () =>
      api.post<{ number: string }>('/ledger/entries', {
        date,
        memo,
        lines: lines.map((l) => ({ ledgerAccountId: l.ledgerAccountId, debit: l.debit || '0', credit: l.credit || '0', supplierId: l.supplierId || null })),
      }),
    onSuccess: (r) => {
      toast.success(t('ledger.posted', { number: r.number }));
      void qc.invalidateQueries({ queryKey: ['ledger-entries'] });
      void qc.invalidateQueries({ queryKey: ['ledger-chart'] });
      onPosted();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Card>
      <CardContent className="grid gap-4 pt-5">
        <p className="rounded-md bg-champagne/40 p-3 text-sm dark:bg-gold/10">{t('ledger.manualHint')}</p>
        <div className="grid gap-3 sm:grid-cols-[12rem_1fr]">
          <Field label={t('ledger.date')}>
            <Input type="date" dir="ltr" value={date} onChange={(e) => setDate(e.target.value)} />
          </Field>
          <Field label={t('ledger.memo')}>
            <Input value={memo} onChange={(e) => setMemo(e.target.value)} />
          </Field>
        </div>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th>{t('ledger.account')}</Th>
              <Th className="w-36">{t('ledger.debit')}</Th>
              <Th className="w-36">{t('ledger.credit')}</Th>
              <Th className="w-10" />
            </Tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <Tr key={l.key} className="hover:bg-transparent">
                <Td>
                  <div className="grid gap-2">
                    <Select value={l.ledgerAccountId} onChange={(e) => set(l.key, { ledgerAccountId: e.target.value, supplierId: '' })}>
                      <option value="">—</option>
                      {postable.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.code} {locale === 'en' && a.nameEn ? a.nameEn : a.nameAr}
                        </option>
                      ))}
                    </Select>
                    {codeOf.get(l.ledgerAccountId) === '2100' && (
                      <Select value={l.supplierId} onChange={(e) => set(l.key, { supplierId: e.target.value })}>
                        <option value="">{t('ledger.supplier')}</option>
                        {suppliers.data?.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                      </Select>
                    )}
                  </div>
                </Td>
                <Td>
                  <Input dir="ltr" inputMode="decimal" value={l.debit} onChange={(e) => set(l.key, { debit: e.target.value, credit: e.target.value ? '' : l.credit })} />
                </Td>
                <Td>
                  <Input dir="ltr" inputMode="decimal" value={l.credit} onChange={(e) => set(l.key, { credit: e.target.value, debit: e.target.value ? '' : l.debit })} />
                </Td>
                <Td>
                  {lines.length > 2 && (
                    <Button size="icon" variant="ghost" onClick={() => setLines(lines.filter((x) => x.key !== l.key))}>
                      <Trash2 />
                    </Button>
                  )}
                </Td>
              </Tr>
            ))}
            <Tr className="font-semibold hover:bg-transparent">
              <Td>
                <Button size="sm" variant="outline" onClick={() => setLines([...lines, blank(Math.max(...lines.map((x) => x.key)) + 1)])}>
                  <Plus />
                  {t('ledger.addLine')}
                </Button>
              </Td>
              <Td className="tabular">{formatMoney(dr / 100, locale)}</Td>
              <Td className="tabular">{formatMoney(cr / 100, locale)}</Td>
              <Td />
            </Tr>
          </tbody>
        </Table>
        <div className="flex items-center justify-between">
          <span className={cn('text-sm', dr === cr ? 'text-sage' : 'text-red-700')}>
            {t('ledger.difference')}: <b className="tabular">{formatMoney(Math.abs(dr - cr) / 100, locale)}</b>
          </span>
          <Button disabled={save.isPending || dr === 0 || dr !== cr || !memo.trim()} onClick={() => save.mutate()}>
            {t('ledger.post')}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function PeriodFilter({ from, to, onChange }: { from: string; to: string; onChange: (v: { from: string; to: string }) => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-end gap-3 border-b border-stone-200 p-3">
      <Field label={t('ledger.from')}>
        <Input type="date" dir="ltr" value={from} onChange={(e) => onChange({ from: e.target.value, to })} />
      </Field>
      <Field label={t('ledger.to')}>
        <Input type="date" dir="ltr" value={to} onChange={(e) => onChange({ from, to: e.target.value })} />
      </Field>
    </div>
  );
}

const periodQs = (p: { from: string; to: string }) => new URLSearchParams(Object.entries(p).filter(([, v]) => v) as [string, string][]).toString();

interface TrialBalance {
  balanced: boolean;
  lines: { id: string; code: string; nameAr: string; nameEn: string | null; openingDebit: string; openingCredit: string; periodDebit: string; periodCredit: string; closingDebit: string; closingCredit: string }[];
  totals: { openingDebit: string; openingCredit: string; periodDebit: string; periodCredit: string; closingDebit: string; closingCredit: string };
}

function TrialBalanceTab() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const [p, setP] = useState({ from: '', to: '' });
  const q = useQuery({ queryKey: ['trial-balance', p], queryFn: ({ signal }) => api.get<TrialBalance>(`/ledger/trial-balance?${periodQs(p)}`, signal) });
  const m = (v: string) => (Number(v) ? formatMoney(v, locale) : '');
  const cols = ['openingDebit', 'openingCredit', 'periodDebit', 'periodCredit', 'closingDebit', 'closingCredit'] as const;
  return (
    <Card>
      <PeriodFilter from={p.from} to={p.to} onChange={setP} />
      {q.data && (
        <div className={cn('px-4 pt-3 text-sm font-semibold', q.data.balanced ? 'text-sage' : 'text-red-700')}>{q.data.balanced ? t('ledger.balanced') : t('ledger.notBalanced')}</div>
      )}
      <Table>
        <thead>
          <Tr className="hover:bg-transparent">
            <Th rowSpan={2}>{t('ledger.code')}</Th>
            <Th rowSpan={2}>{t('ledger.account')}</Th>
            <Th colSpan={2} className="text-center">{t('ledger.opening')}</Th>
            <Th colSpan={2} className="text-center">{t('ledger.period')}</Th>
            <Th colSpan={2} className="text-center">{t('ledger.closing')}</Th>
          </Tr>
          <Tr className="hover:bg-transparent">
            {cols.map((c) => (
              <Th key={c}>{t(c.endsWith('Debit') ? 'ledger.debit' : 'ledger.credit')}</Th>
            ))}
          </Tr>
        </thead>
        <tbody>
          {q.data?.lines.map((l) => (
            <Tr key={l.id}>
              <Td className="tabular text-stone-500">{l.code}</Td>
              <Td>{locale === 'en' && l.nameEn ? l.nameEn : l.nameAr}</Td>
              {cols.map((c) => (
                <Td key={c} className="tabular">
                  {m(l[c])}
                </Td>
              ))}
            </Tr>
          ))}
          {q.data && (
            <Tr className="font-bold hover:bg-transparent">
              <Td />
              <Td>{t('ledger.total')}</Td>
              {cols.map((c) => (
                <Td key={c} className="tabular">
                  {formatMoney(q.data.totals[c], locale)}
                </Td>
              ))}
            </Tr>
          )}
        </tbody>
      </Table>
    </Card>
  );
}

interface Income {
  sales: string;
  returns: string;
  shippingRevenue: string;
  netSales: string;
  cogs: string;
  grossProfit: string;
  grossMarginPercent: string | null;
  otherIncome: { code: string; nameAr?: string; nameEn?: string; value: string }[];
  expenses: { code: string; nameAr: string; nameEn: string | null; value: string }[];
  totalExpenses: string;
  netProfit: string;
}

function IncomeTab() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const [p, setP] = useState({ from: '', to: '' });
  const q = useQuery({ queryKey: ['income-statement', p], queryFn: ({ signal }) => api.get<Income>(`/ledger/income-statement?${periodQs(p)}`, signal) });
  const d = q.data;
  const row = (label: string, value: string | number, opts: { bold?: boolean; minus?: boolean; indent?: boolean } = {}) => (
    <div className={cn('flex justify-between border-b border-stone-100 py-2', opts.bold && 'text-base font-bold', opts.indent && 'ps-6 text-sm text-stone-600')}>
      <span>{label}</span>
      <span className={cn('tabular', Number(value) < 0 && 'text-red-700')}>
        {opts.minus && Number(value) ? '(' : ''}
        {formatMoney(value, locale)}
        {opts.minus && Number(value) ? ')' : ''}
      </span>
    </div>
  );
  const nm = (x: { nameAr?: string; nameEn?: string | null }) => (locale === 'en' && x.nameEn ? x.nameEn : x.nameAr ?? '');
  return (
    <Card>
      <PeriodFilter from={p.from} to={p.to} onChange={setP} />
      {d && (
        <CardContent className="mx-auto w-full max-w-2xl pt-4">
          {row(t('ledger.sales'), d.sales)}
          {row(t('ledger.returns'), d.returns, { minus: true })}
          {Number(d.shippingRevenue) !== 0 && row(t('ledger.shippingRevenue'), d.shippingRevenue)}
          {row(t('ledger.netSales'), d.netSales, { bold: true })}
          {row(t('ledger.cogs'), d.cogs, { minus: true })}
          {row(t('ledger.grossProfit'), d.grossProfit, { bold: true })}
          {d.grossMarginPercent != null && (
            <div className="py-1 text-end text-xs text-stone-500">
              {t('ledger.margin')}: <span className="tabular">{d.grossMarginPercent}%</span>
            </div>
          )}
          {d.otherIncome.length > 0 && (
            <>
              <div className="pt-3 text-sm font-semibold">{t('ledger.otherIncome')}</div>
              {d.otherIncome.map((o) => (
                <Fragment key={o.code}>{row(nm(o), o.value, { indent: true })}</Fragment>
              ))}
            </>
          )}
          <div className="pt-3 text-sm font-semibold">{t('ledger.expensesTotal')}</div>
          {d.expenses.map((x) => (
            <Fragment key={x.code}>{row(nm(x), x.value, { indent: true })}</Fragment>
          ))}
          {row(t('ledger.expensesTotal'), d.totalExpenses, { minus: true })}
          <div className={cn('mt-3 flex justify-between rounded-md p-3 text-lg font-bold', Number(d.netProfit) >= 0 ? 'bg-sage/15' : 'bg-red-50 text-red-800')}>
            <span>{t('ledger.netProfit')}</span>
            <span className="tabular">{formatMoney(d.netProfit, locale)}</span>
          </div>
        </CardContent>
      )}
    </Card>
  );
}

interface BsGroup {
  code: string;
  nameAr: string;
  nameEn: string;
  total: string;
  lines: { code: string; nameAr: string; nameEn: string; balance: string }[];
}
interface BalanceSheet {
  at: string;
  yearStart: string;
  assets: BsGroup[];
  liabilities: BsGroup[];
  equity: BsGroup[];
  profitEarlierYears: string;
  profitThisYear: string;
  totalAssets: string;
  totalLiabilities: string;
  totalEquity: string;
  totalLiabilitiesAndEquity: string;
  balanced: boolean;
}

/** Balance sheet at a date: assets on one side, liabilities + equity (with profit to date) on the other. */
function BalanceSheetTab() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const [at, setAt] = useState(today());
  const q = useQuery({ queryKey: ['balance-sheet', at], queryFn: ({ signal }) => api.get<BalanceSheet>(`/ledger/balance-sheet?${at ? `at=${at}` : ''}`, signal) });
  const d = q.data;
  const nm = (x: { nameAr: string; nameEn: string | null }) => (locale === 'en' && x.nameEn ? x.nameEn : x.nameAr);
  const money = (v: string) => <span className={cn('tabular', Number(v) < 0 && 'text-red-700')}>{formatMoney(v, locale)}</span>;
  const groups = (gs: BsGroup[]) =>
    gs.map((g) => (
      <div key={g.code} className="py-1">
        <div className="flex justify-between border-b border-stone-100 py-1.5 font-semibold">
          <span>{nm(g)}</span>
          {money(g.total)}
        </div>
        {g.lines.length > 1 &&
          g.lines.map((l) => (
            <div key={l.code} className="flex justify-between py-1 ps-5 text-sm text-stone-600">
              <span>{nm(l)}</span>
              {money(l.balance)}
            </div>
          ))}
      </div>
    ));
  const total = (label: string, v: string) => (
    <div className="mt-2 flex justify-between rounded-md bg-stone-100 p-2.5 font-bold dark:bg-stone-800">
      <span>{label}</span>
      {money(v)}
    </div>
  );
  return (
    <Card>
      <div className="flex flex-wrap items-end gap-3 border-b border-stone-200 p-3">
        <Field label={t('ledger.at')}>
          <Input type="date" dir="ltr" value={at} onChange={(e) => setAt(e.target.value)} />
        </Field>
        {d && <div className={cn('pb-2 text-sm font-semibold', d.balanced ? 'text-sage' : 'text-red-700')}>{d.balanced ? t('ledger.bsBalanced') : t('ledger.notBalanced')}</div>}
      </div>
      {d && (
        <CardContent className="grid gap-6 pt-4 md:grid-cols-2">
          <section>
            <h3 className="mb-1 text-base font-bold">{t('ledger.assets')}</h3>
            {d.assets.length ? groups(d.assets) : <p className="py-2 text-sm text-stone-500">—</p>}
            {total(t('ledger.totalAssets'), d.totalAssets)}
          </section>
          <section>
            <h3 className="mb-1 text-base font-bold">{t('ledger.liabilities')}</h3>
            {d.liabilities.length ? groups(d.liabilities) : <p className="py-2 text-sm text-stone-500">—</p>}
            {total(t('ledger.totalLiabilities'), d.totalLiabilities)}
            <h3 className="mb-1 mt-5 text-base font-bold">{t('ledger.equity')}</h3>
            {groups(d.equity)}
            <div className="flex justify-between border-b border-stone-100 py-1.5 font-semibold">
              <span>{t('ledger.profitEarlierYears')}</span>
              {money(d.profitEarlierYears)}
            </div>
            <div className="flex justify-between border-b border-stone-100 py-1.5 font-semibold">
              <span>{t('ledger.profitThisYear', { from: formatDate(d.yearStart, locale) })}</span>
              {money(d.profitThisYear)}
            </div>
            {total(t('ledger.totalEquity'), d.totalEquity)}
            {total(t('ledger.totalLiabilitiesAndEquity'), d.totalLiabilitiesAndEquity)}
          </section>
        </CardContent>
      )}
    </Card>
  );
}

interface Periods {
  closedThrough: string | null;
  today: string;
  history: { id: string; closedThrough: string; note: string | null; closedByName: string | null; createdAt: string; active: boolean; reopenedAt: string | null; reopenedByName: string | null; reopenReason: string | null }[];
}
interface CloseCheck {
  ready: boolean;
  pendingExpenses: { id: string; number: string; date: string; amount: string }[];
  draftPayroll: { id: string; number: string; month: string }[];
}

/** Last day of the previous month (Cairo), the usual date to close through. */
const lastMonthEnd = () => {
  const [y, m] = today().split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10);
};

/** Month close: lock the books through a date so nothing can be recorded on or before it. */
function PeriodsTab() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const { can } = useAuth();
  const qc = useQueryClient();
  const periods = useQuery({ queryKey: ['periods'], queryFn: ({ signal }) => api.get<Periods>('/ledger/periods', signal) });
  const [through, setThrough] = useState(lastMonthEnd());
  const [note, setNote] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [reopening, setReopening] = useState(false);
  const canClose = can('finance.period.close');
  const check = useQuery({
    queryKey: ['period-check', through],
    queryFn: ({ signal }) => api.get<CloseCheck>(`/ledger/periods/check?through=${through}`, signal),
    enabled: canClose && !!through,
  });
  const refresh = () => {
    for (const k of ['periods', 'period-check']) void qc.invalidateQueries({ queryKey: [k] });
  };
  const close = useMutation({
    mutationFn: () => api.post<{ closedThrough: string }>('/ledger/periods/close', { through, note: note || null }),
    onSuccess: (r) => {
      toast.success(t('ledger.closed_ok', { date: formatDate(r.closedThrough, locale) }));
      setConfirming(false);
      setNote('');
      refresh();
    },
    onError: (e) => {
      setConfirming(false);
      errorToast(e, t('common.error'));
      refresh();
    },
  });
  const p = periods.data;
  const tooLate = !!p && through >= p.today;
  const alreadyClosed = !!p?.closedThrough && through <= p.closedThrough;
  return (
    <div className="grid gap-4">
      <Card>
        <CardContent className="flex flex-wrap items-center gap-3 pt-5">
          {p?.closedThrough ? <Lock className="size-5 text-gold" /> : <LockOpen className="size-5 text-stone-400" />}
          <div className="flex-1">
            <p className="font-semibold">{p?.closedThrough ? t('ledger.closedThrough', { date: formatDate(p.closedThrough, locale) }) : t('ledger.noClose')}</p>
            <p className="text-sm text-stone-500">{t('ledger.closeHint')}</p>
          </div>
          {p?.closedThrough && can('finance.period.reopen') && (
            <Button variant="outline" onClick={() => setReopening(true)}>
              <LockOpen />
              {t('ledger.reopen')}
            </Button>
          )}
        </CardContent>
      </Card>

      {canClose && (
        <Card>
          <CardContent className="grid gap-3 pt-5">
            <h3 className="font-semibold">{t('ledger.closeTitle')}</h3>
            <div className="flex flex-wrap items-end gap-3">
              <Field label={t('ledger.closeThrough')}>
                <Input type="date" dir="ltr" value={through} max={p?.today} onChange={(e) => setThrough(e.target.value)} />
              </Field>
              <div className="min-w-64 flex-1">
                <Field label={t('ledger.closeNote')}>
                  <Input value={note} onChange={(e) => setNote(e.target.value)} />
                </Field>
              </div>
              <Button onClick={() => setConfirming(true)} disabled={!through || tooLate || alreadyClosed || !check.data?.ready || close.isPending}>
                <Lock />
                {t('ledger.close')}
              </Button>
            </div>
            {tooLate && <p className="text-sm text-red-700">{t('ledger.closeTooLate')}</p>}
            {alreadyClosed && <p className="text-sm text-stone-600">{t('ledger.closeAlready')}</p>}
            {!tooLate && !alreadyClosed && check.data && !check.data.ready && (
              <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
                <p className="mb-1 font-semibold">{t('ledger.closeBlocked')}</p>
                <ul className="list-inside list-disc">
                  {check.data.pendingExpenses.length > 0 && <li>{t('ledger.blockExpenses', { count: check.data.pendingExpenses.length, list: check.data.pendingExpenses.slice(0, 5).map((e) => e.number).join('، ') })}</li>}
                  {check.data.draftPayroll.length > 0 && <li>{t('ledger.blockPayroll', { list: check.data.draftPayroll.map((r) => r.month).join('، ') })}</li>}
                </ul>
              </div>
            )}
            {!tooLate && !alreadyClosed && check.data?.ready && <p className="text-sm text-sage">{t('ledger.closeReady')}</p>}
          </CardContent>
        </Card>
      )}

      {(p?.history.length ?? 0) > 0 && (
        <Card>
          <Table>
            <thead>
              <Tr className="hover:bg-transparent">
                <Th>{t('ledger.closeThrough')}</Th>
                <Th>{t('ledger.closedBy')}</Th>
                <Th>{t('ledger.closeNote')}</Th>
                <Th>{t('ledger.status')}</Th>
              </Tr>
            </thead>
            <tbody>
              {p!.history.map((h) => (
                <Tr key={h.id}>
                  <Td className="tabular">{formatDate(h.closedThrough, locale)}</Td>
                  <Td>
                    {h.closedByName ?? '—'}
                    <div className="text-xs text-stone-500">{formatDate(h.createdAt, locale)}</div>
                  </Td>
                  <Td className="text-sm">{h.note ?? '—'}</Td>
                  <Td>
                    {h.reopenedAt ? (
                      <div>
                        <Badge tone="warning">{t('ledger.reopened')}</Badge>
                        <div className="text-xs text-stone-500">
                          {h.reopenedByName} · {formatDate(h.reopenedAt, locale)} — {h.reopenReason}
                        </div>
                      </div>
                    ) : h.active ? (
                      <Badge tone="success">{t('ledger.activeClose')}</Badge>
                    ) : (
                      <Badge>{t('ledger.olderClose')}</Badge>
                    )}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}

      {confirming && (
        <Dialog open onOpenChange={(o) => !o && setConfirming(false)}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>{t('ledger.closeConfirmTitle', { date: formatDate(through, locale) })}</DialogTitle>
            </DialogHeader>
            <p className="text-sm text-stone-600">{t('ledger.closeConfirm')}</p>
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirming(false)}>
                {t('common.cancel')}
              </Button>
              <Button onClick={() => close.mutate()} disabled={close.isPending}>
                <Lock />
                {t('ledger.close')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {reopening && p?.closedThrough && <ReopenDialog date={p.closedThrough} onClose={() => setReopening(false)} onDone={refresh} />}
    </div>
  );
}

function ReopenDialog({ date, onClose, onDone }: { date: string; onClose: () => void; onDone: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const reopen = useMutation({
    mutationFn: () => api.post<{ closedThrough: string | null }>('/ledger/periods/reopen', { reason }),
    onSuccess: () => {
      toast.success(t('ledger.reopened_ok'));
      onDone();
      onClose();
    },
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('ledger.reopenTitle', { date: formatDate(date, locale) })}</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-stone-600">{t('ledger.reopenHint')}</p>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            setErrors({});
            reopen.mutate();
          }}
        >
          <Field label={t('ledger.reopenReason')} error={errors.reason}>
            <Input autoFocus value={reason} onChange={(e) => setReason(e.target.value)} required minLength={5} />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={reopen.isPending || reason.trim().length < 5}>
              <LockOpen />
              {t('ledger.reopen')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
