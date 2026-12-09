import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, RotateCcw, Trash2 } from 'lucide-react';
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
  ] as const;
  const [tab, setTab] = useState<(typeof tabs)[number]['key']>('chart');
  return (
    <div className="mx-auto grid max-w-7xl gap-4">
      <PageHeader title={t('ledger.title')} subtitle={t('ledger.subtitle')} />
      <div className="flex flex-wrap gap-1 border-b border-stone-200">
        {tabs
          .filter((x) => x.show)
          .map((x) => (
            <button key={x.key} onClick={() => setTab(x.key)} className={cn('-mb-px border-b-2 px-4 py-2 text-sm', tab === x.key ? 'border-gold font-semibold' : 'border-transparent text-stone-500 hover:text-ink')}>
              {t(`ledger.${x.key}`)}
            </button>
          ))}
      </div>
      {tab === 'chart' && <ChartTab />}
      {tab === 'entries' && <EntriesTab />}
      {tab === 'manual' && <ManualTab onPosted={() => setTab('entries')} />}
      {tab === 'trialBalance' && <TrialBalanceTab />}
      {tab === 'incomeStatement' && <IncomeTab />}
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
