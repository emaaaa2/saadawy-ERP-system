import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeftRight, FileText, MinusCircle, Pencil, PlusCircle, Power } from 'lucide-react';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast } from '@/auth/auth';
import type { Page } from '@/catalog/types';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, cairoToday, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { formatDateTime, type Locale } from '@/i18n';
import { formatMoney } from '@/lib/format';
import { cn } from '@/lib/utils';

interface Account {
  id: string;
  name: string;
  type: string;
  status: 'ACTIVE' | 'INACTIVE' | 'ARCHIVED';
  isDefault: boolean;
  balance: string;
  ledgerCode: string;
  branch: { code: string; nameAr: string } | null;
  devices: { code: string; name: string }[];
}
interface Voucher {
  id: string;
  number: string;
  type: 'TRANSFER' | 'DEPOSIT' | 'WITHDRAWAL';
  purpose: string;
  amount: string;
  description: string;
  createdAt: string;
  fromName: string | null;
  toName: string | null;
  userName: string | null;
}

export const useTreasuryAccounts = () => useQuery({ queryKey: ['treasury-accounts'], queryFn: ({ signal }) => api.get<Account[]>('/treasury/accounts', signal) });

interface OverviewAccount extends Account {
  opening: string;
  inflow: string;
  outflow: string;
  closing: string;
  movements: number;
}
interface Movement {
  id: string;
  number: string;
  createdAt: string;
  type: string;
  amount: string;
  balanceAfter: string;
  description: string | null;
  accountId: string;
  accountName: string;
  accountType: string | null;
  userName: string | null;
}
interface Overview {
  from: string;
  to: string;
  accounts: OverviewAccount[];
  totals: { inflow: string; outflow: string; net: string };
  byType: { type: string; count: number; amount: string }[];
  total: number;
  page: number;
  pageSize: number;
  items: Movement[];
}

const TXN_TYPES = ['SALE_RECEIPT', 'REFUND', 'EXPENSE', 'SUPPLIER_PAYMENT', 'SUPPLIER_REFUND', 'CARRIER_SETTLEMENT', 'TRANSFER_IN', 'TRANSFER_OUT', 'DEPOSIT', 'WITHDRAWAL', 'PAYROLL', 'SHIFT_DIFFERENCE', 'ADJUSTMENT', 'OPENING'] as const;
const PAGE_SIZE = 50;

/** One card per kind of money: cash, e-wallet, InstaPay, bank, and each card machine on its own (Fawry, Paymob…). */
function balanceGroups(accounts: OverviewAccount[], t: (k: string) => string) {
  const groups: { key: string; label: string; filter: { accountType?: string; accountId?: string }; balance: number; inflow: number; outflow: number }[] = [];
  const add = (key: string, label: string, filter: { accountType?: string; accountId?: string }, list: OverviewAccount[]) => {
    if (!list.length) return;
    groups.push({ key, label, filter, balance: list.reduce((s, a) => s + Number(a.balance), 0), inflow: list.reduce((s, a) => s + Number(a.inflow), 0), outflow: list.reduce((s, a) => s + Number(a.outflow), 0) });
  };
  const live = accounts.filter((a) => a.status === 'ACTIVE' || Number(a.balance) !== 0);
  for (const type of ['CASH_BOX', 'E_WALLET', 'INSTAPAY', 'BANK'] as const) add(type, t(`cash.${type}`), { accountType: type }, live.filter((a) => a.type === type));
  for (const a of live.filter((x) => x.type === 'CARD_CLEARING')) add(a.id, a.name.replace(/^حساب\s+/, ''), { accountId: a.id }, [a]);
  return groups;
}

export function TreasuryPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const today = cairoToday();
  const f = {
    from: params.get('from') ?? today,
    to: params.get('to') ?? params.get('from') ?? today,
    accountType: params.get('accountType') ?? '',
    accountId: params.get('accountId') ?? '',
    txnType: params.get('txnType') ?? '',
    tab: (params.get('tab') ?? 'boxes') as 'boxes' | 'movements' | 'vouchers',
    page: params.get('page') ?? '1',
  };
  const set = (changes: Record<string, string>) => {
    const n = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) (v ? n.set(k, v) : n.delete(k));
    if (!('page' in changes)) n.delete('page');
    setParams(n, { replace: true });
  };
  const qs = new URLSearchParams({
    from: f.from,
    to: f.to,
    page: f.page,
    pageSize: String(PAGE_SIZE),
    ...(f.accountType ? { accountType: f.accountType } : {}),
    ...(f.accountId ? { accountId: f.accountId } : {}),
    ...(f.txnType ? { txnType: f.txnType } : {}),
  });
  const overview = useQuery({
    queryKey: ['treasury-overview', qs.toString()],
    queryFn: ({ signal }) => api.get<Overview>(`/treasury/overview?${qs}`, signal),
    placeholderData: keepPreviousData,
  });
  const accounts = overview.data?.accounts ?? [];
  const [voucher, setVoucher] = useState<{ type: Voucher['type']; from?: string; to?: string } | null>(null);
  const [creating, setCreating] = useState(false);
  const [statementOf, setStatementOf] = useState<Account | null>(null);
  const [renaming, setRenaming] = useState<Account | null>(null);
  const vouchers = useQuery({
    queryKey: ['vouchers', f.from, f.to],
    queryFn: ({ signal }) => api.get<Page<Voucher>>(`/treasury/vouchers?${new URLSearchParams({ from: f.from, to: f.to, pageSize: '200' })}`, signal),
    enabled: f.tab === 'vouchers',
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['treasury-overview'] });
    void qc.invalidateQueries({ queryKey: ['treasury-accounts'] });
  };
  const toggle = useMutation({
    mutationFn: (a: Account) => api.patch(`/treasury/accounts/${a.id}`, { status: a.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE' }),
    onSuccess: () => {
      toast.success(t('common.saved'));
      refresh();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  const active = accounts.filter((a) => a.status === 'ACTIVE');
  const total = active.reduce((s, a) => s + Number(a.balance), 0);
  const groups = balanceGroups(accounts, t as never);
  const boxesShown = accounts.filter((a) => (!f.accountType || a.type === f.accountType) && (!f.accountId || a.id === f.accountId) && (a.status === 'ACTIVE' || Number(a.balance) !== 0 || a.movements > 0));
  const sum = (k: 'opening' | 'inflow' | 'outflow' | 'closing' | 'balance') => boxesShown.reduce((s, a) => s + Number(a[k]), 0);
  const page = Number(f.page);
  const pages = Math.max(1, Math.ceil((overview.data?.total ?? 0) / PAGE_SIZE));
  const showMovementsOf = (filter: { accountType?: string; accountId?: string }) => set({ accountType: filter.accountType ?? '', accountId: filter.accountId ?? '', tab: 'movements' });
  const typeOptions = [...new Set(accounts.map((a) => a.type))];

  return (
    <div className="mx-auto grid max-w-7xl gap-4">
      <PageHeader
        title={t('treasury.pageTitle')}
        subtitle={t('treasury.pageSubtitle')}
        actions={
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => setVoucher({ type: 'DEPOSIT' })}>
              <PlusCircle />
              {t('treasury.deposit')}
            </Button>
            <Button variant="outline" onClick={() => setVoucher({ type: 'WITHDRAWAL' })}>
              <MinusCircle />
              {t('treasury.withdraw')}
            </Button>
            <Button onClick={() => setVoucher({ type: 'TRANSFER' })}>
              <ArrowLeftRight />
              {t('treasury.transfer')}
            </Button>
          </div>
        }
      />

      {/* Live balances: the total and each kind of money (cash, wallet, InstaPay, Fawry, Paymob…). A card shows that money's movements. */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
        <Card className="col-span-2 sm:col-span-1">
          <CardContent className="grid gap-1 pt-4">
            <span className="text-xs text-stone-500">{t('treasury.totalCash')}</span>
            <span className="text-xl font-bold tabular">{formatMoney(total, locale)}</span>
            <button type="button" className="text-start text-xs text-olive hover:underline dark:text-gold" onClick={() => showMovementsOf({})}>
              {t('treasury.allMovements')}
            </button>
          </CardContent>
        </Card>
        {groups.map((g) => {
          const selected = (g.filter.accountType && f.accountType === g.filter.accountType) || (g.filter.accountId && f.accountId === g.filter.accountId);
          return (
            <button key={g.key} type="button" onClick={() => showMovementsOf(g.filter)} className="text-start" data-testid="treasury-group">
              <Card className={cn('h-full transition-colors hover:border-gold', selected && 'border-gold ring-1 ring-gold')}>
                <CardContent className="grid gap-1 pt-4">
                  <span className="truncate text-xs text-stone-500">{g.label}</span>
                  <span className={cn('text-lg font-semibold tabular', g.balance < 0 && 'text-red-700')}>{formatMoney(g.balance, locale)}</span>
                  <span className="flex flex-wrap gap-x-2 text-[11px] tabular">
                    <span className="text-sage">+{formatMoney(g.inflow, locale)}</span>
                    <span className="text-red-700">−{formatMoney(g.outflow, locale)}</span>
                  </span>
                </CardContent>
              </Card>
            </button>
          );
        })}
      </div>

      {/* One set of filters for the whole page. */}
      <Card>
        <CardContent className="flex flex-wrap items-start gap-3 pt-4">
          <Field label={t('ledger.from')}>
            <Input type="date" dir="ltr" className="w-40" value={f.from} max={f.to} onChange={(e) => e.target.value && set({ from: e.target.value, ...(e.target.value > f.to ? { to: e.target.value } : {}) })} />
          </Field>
          <Field label={t('ledger.to')}>
            <Input type="date" dir="ltr" className="w-40" value={f.to} min={f.from} onChange={(e) => e.target.value && set({ to: e.target.value })} />
          </Field>
          <Field label={t('treasury.boxType')}>
            <Select className="w-40" value={f.accountType} onChange={(e) => set({ accountType: e.target.value, accountId: '' })}>
              <option value="">{t('treasury.allTypes')}</option>
              {typeOptions.map((type) => (
                <option key={type} value={type}>
                  {t(`cash.${type}` as never, { defaultValue: type })}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t('treasury.box')}>
            <Select className="w-52" value={f.accountId} onChange={(e) => set({ accountId: e.target.value })}>
              <option value="">{t('treasury.allBoxes')}</option>
              {accounts
                .filter((a) => !f.accountType || a.type === f.accountType)
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
            </Select>
          </Field>
          <Field label={t('treasury.movementType')}>
            <Select className="w-44" value={f.txnType} onChange={(e) => set({ txnType: e.target.value, ...(e.target.value ? { tab: 'movements' } : {}) })}>
              <option value="">{t('treasury.allMovementTypes')}</option>
              {TXN_TYPES.map((type) => (
                <option key={type} value={type}>
                  {t(`treasury.txn.${type}` as never)}
                </option>
              ))}
            </Select>
          </Field>
          {(f.accountType || f.accountId || f.txnType || f.from !== today || f.to !== today) && (
            <Button variant="ghost" size="sm" className="mt-6" onClick={() => setParams(f.tab === 'boxes' ? {} : { tab: f.tab }, { replace: true })}>
              {t('treasury.clearFilters')}
            </Button>
          )}
        </CardContent>
        {overview.data && (
          <div className="flex flex-wrap gap-x-6 gap-y-1 border-t border-stone-200 px-6 py-3 text-sm">
            <span>
              {t('treasury.inflow')}: <b className="tabular text-sage">{formatMoney(overview.data.totals.inflow, locale)}</b>
            </span>
            <span>
              {t('treasury.outflow')}: <b className="tabular text-red-700">{formatMoney(overview.data.totals.outflow, locale)}</b>
            </span>
            <span>
              {t('treasury.net')}: <b className="tabular">{formatMoney(overview.data.totals.net, locale)}</b>
            </span>
            <span className="text-stone-500">
              {t('treasury.movementsCount')}: <b className="tabular">{overview.data.total}</b>
            </span>
          </div>
        )}
      </Card>

      <div className="flex gap-1 overflow-x-auto border-b border-stone-200">
        {(['boxes', 'movements', 'vouchers'] as const).map((k) => (
          <button key={k} onClick={() => set({ tab: k })} className={cn('-mb-px shrink-0 whitespace-nowrap border-b-2 px-4 py-2 text-sm', f.tab === k ? 'border-gold font-semibold' : 'border-transparent text-stone-500 hover:text-ink')}>
            {t(`treasury.tab_${k}`)}
          </button>
        ))}
      </div>

      {f.tab === 'boxes' && (
        <Card>
          <div className="flex justify-end border-b border-stone-200 p-3">
            <Button size="sm" variant="outline" onClick={() => setCreating(true)}>
              <PlusCircle />
              {t('treasury.newAccount')}
            </Button>
          </div>
          <Table>
            <thead>
              <Tr className="hover:bg-transparent">
                <Th>{t('treasury.name')}</Th>
                <Th>{t('treasury.type')}</Th>
                <Th>{t('treasury.opening')}</Th>
                <Th>{t('treasury.inflow')}</Th>
                <Th>{t('treasury.outflow')}</Th>
                <Th>{t('treasury.closing')}</Th>
                <Th>{t('treasury.balanceNow')}</Th>
                <Th />
              </Tr>
            </thead>
            <tbody>
              {boxesShown.map((a) => (
                <Tr key={a.id} className={a.status !== 'ACTIVE' ? 'opacity-50' : ''}>
                  <Td className="font-medium">
                    <button type="button" className="text-start hover:underline" title={t('treasury.showMovements')} onClick={() => showMovementsOf({ accountId: a.id })}>
                      {a.name}
                    </button>{' '}
                    {a.isDefault && <Badge tone="success">{t('cash.main')}</Badge>} {a.status !== 'ACTIVE' && <Badge tone="muted">{t('treasury.inactive')}</Badge>}
                    <div className="text-xs font-normal text-stone-500">
                      {[a.branch?.nameAr, a.ledgerCode, a.devices.map((d) => d.code).join('، ')].filter(Boolean).join(' · ')}
                    </div>
                  </Td>
                  <Td>{t(`cash.${a.type}` as never, { defaultValue: a.type })}</Td>
                  <Td className="tabular">{formatMoney(a.opening, locale)}</Td>
                  <Td className="tabular text-sage">{Number(a.inflow) ? formatMoney(a.inflow, locale) : '—'}</Td>
                  <Td className="tabular text-red-700">{Number(a.outflow) ? formatMoney(a.outflow, locale) : '—'}</Td>
                  <Td className="font-semibold tabular">{formatMoney(a.closing, locale)}</Td>
                  <Td className={cn('text-lg font-semibold tabular', Number(a.balance) < 0 && 'text-red-700')}>{formatMoney(a.balance, locale)}</Td>
                  <Td>
                    <div className="flex justify-end gap-1">
                      <Button size="icon" variant="ghost" title={t('treasury.statement')} onClick={() => setStatementOf(a)}>
                        <FileText />
                      </Button>
                      <Button size="icon" variant="ghost" title={t('treasury.rename')} onClick={() => setRenaming(a)}>
                        <Pencil />
                      </Button>
                      {!a.isDefault && (
                        <Button size="icon" variant="ghost" title={a.status === 'ACTIVE' ? t('treasury.deactivate') : t('treasury.activate')} onClick={() => toggle.mutate(a)}>
                          <Power className={a.status === 'ACTIVE' ? 'text-red-700' : 'text-sage'} />
                        </Button>
                      )}
                    </div>
                  </Td>
                </Tr>
              ))}
            </tbody>
            {boxesShown.length > 1 && (
              <tfoot>
                <Tr className="bg-tint/40 font-semibold hover:bg-tint/40">
                  <Td colSpan={2}>{t('treasury.totalRow')}</Td>
                  <Td className="tabular">{formatMoney(sum('opening'), locale)}</Td>
                  <Td className="tabular text-sage">{formatMoney(sum('inflow'), locale)}</Td>
                  <Td className="tabular text-red-700">{formatMoney(sum('outflow'), locale)}</Td>
                  <Td className="tabular">{formatMoney(sum('closing'), locale)}</Td>
                  <Td className="tabular">{formatMoney(sum('balance'), locale)}</Td>
                  <Td />
                </Tr>
              </tfoot>
            )}
          </Table>
          {overview.data && boxesShown.length === 0 && <p className="p-6 text-center text-sm text-stone-500">{t('common.none')}</p>}
        </Card>
      )}

      {f.tab === 'movements' && (
        <Card>
          {!!overview.data?.byType.length && (
            <div className="flex flex-wrap gap-2 border-b border-stone-200 p-3 text-xs">
              {overview.data.byType.map((b) => (
                <button key={b.type} type="button" onClick={() => set({ txnType: f.txnType === b.type ? '' : b.type })} className={cn('rounded-full border px-3 py-1', f.txnType === b.type ? 'border-gold bg-tint' : 'border-stone-300 hover:border-gold')}>
                  {t(`treasury.txn.${b.type}` as never, { defaultValue: b.type })} · {b.count} · <span className="tabular">{formatMoney(b.amount, locale)}</span>
                </button>
              ))}
            </div>
          )}
          <Table>
            <thead>
              <Tr className="hover:bg-transparent">
                <Th>{t('treasury.date')}</Th>
                <Th>{t('treasury.box')}</Th>
                <Th>{t('treasury.type')}</Th>
                <Th>{t('treasury.description')}</Th>
                <Th>{t('treasury.inflow')}</Th>
                <Th>{t('treasury.outflow')}</Th>
                <Th>{t('treasury.balanceAfter')}</Th>
                <Th>{t('treasury.user')}</Th>
              </Tr>
            </thead>
            <tbody>
              {overview.data?.items.map((r) => (
                <Tr key={r.id}>
                  <Td className="whitespace-nowrap tabular">{formatDateTime(r.createdAt, locale)}</Td>
                  <Td>
                    <button type="button" className="text-start hover:underline" onClick={() => set({ accountId: r.accountId, accountType: '' })}>
                      {r.accountName}
                    </button>
                  </Td>
                  <Td>{t(`treasury.txn.${r.type}` as never, { defaultValue: r.type })}</Td>
                  <Td className="max-w-72 truncate" title={r.description ?? ''}>
                    {r.description ?? '—'}
                  </Td>
                  <Td className="tabular text-sage">{Number(r.amount) > 0 ? formatMoney(r.amount, locale) : ''}</Td>
                  <Td className="tabular text-red-700">{Number(r.amount) < 0 ? formatMoney(-Number(r.amount), locale) : ''}</Td>
                  <Td className="font-semibold tabular">{formatMoney(r.balanceAfter, locale)}</Td>
                  <Td>{r.userName}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
          {overview.data?.items.length === 0 && <p className="p-6 text-center text-sm text-stone-500">{t('treasury.noMovements')}</p>}
          {pages > 1 && (
            <div className="flex items-center justify-between border-t border-stone-200 p-3 text-sm">
              <span className="text-stone-500">{t('treasury.pageOf', { page, pages })}</span>
              <div className="flex gap-2">
                <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => set({ page: String(page - 1) })}>
                  {t('treasury.prev')}
                </Button>
                <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => set({ page: String(page + 1) })}>
                  {t('treasury.next')}
                </Button>
              </div>
            </div>
          )}
        </Card>
      )}

      {f.tab === 'vouchers' && (
        <Card>
          <Table>
            <thead>
              <Tr className="hover:bg-transparent">
                <Th>{t('treasury.number')}</Th>
                <Th>{t('treasury.date')}</Th>
                <Th>{t('treasury.purpose')}</Th>
                <Th>{t('treasury.from')}</Th>
                <Th>{t('treasury.to')}</Th>
                <Th>{t('treasury.amount')}</Th>
                <Th>{t('treasury.description')}</Th>
                <Th>{t('treasury.user')}</Th>
              </Tr>
            </thead>
            <tbody>
              {vouchers.data?.items.map((v) => (
                <Tr key={v.id}>
                  <Td dir="ltr" className="whitespace-nowrap text-start font-medium tabular">{v.number}</Td>
                  <Td className="whitespace-nowrap tabular">{formatDateTime(v.createdAt, locale)}</Td>
                  <Td>{t(`treasury.${v.purpose}` as never, { defaultValue: v.purpose })}</Td>
                  <Td>{v.fromName ?? '—'}</Td>
                  <Td>{v.toName ?? '—'}</Td>
                  <Td className="font-semibold tabular">{formatMoney(v.amount, locale)}</Td>
                  <Td className="max-w-64 truncate" title={v.description}>
                    {v.description}
                  </Td>
                  <Td>{v.userName}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
          {vouchers.data?.items.length === 0 && <p className="p-6 text-center text-sm text-stone-500">{t('common.none')}</p>}
        </Card>
      )}
      {voucher && <VoucherDialog initial={voucher} accounts={active} onClose={() => { setVoucher(null); refresh(); }} />}
      {creating && <AccountDialog onClose={() => { setCreating(false); refresh(); }} />}
      {renaming && <AccountDialog account={renaming} onClose={() => { setRenaming(null); refresh(); }} />}
      {statementOf && <StatementDialog account={statementOf} onClose={() => setStatementOf(null)} />}
    </div>
  );
}

function VoucherDialog({ initial, accounts, onClose }: { initial: { type: Voucher['type'] }; accounts: Account[]; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const main = accounts.find((a) => a.isDefault)?.id ?? accounts[0]?.id ?? '';
  const [f, setF] = useState({ type: initial.type, from: main, to: accounts.find((a) => a.id !== main)?.id ?? '', purpose: initial.type === 'DEPOSIT' ? 'CAPITAL' : 'OWNER_DRAWINGS', amount: '', description: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: () =>
      api.post<{ number: string }>(
        '/treasury/vouchers',
        f.type === 'TRANSFER'
          ? { type: 'TRANSFER', fromAccountId: f.from, toAccountId: f.to, amount: f.amount, description: f.description }
          : f.type === 'DEPOSIT'
            ? { type: 'DEPOSIT', toAccountId: f.to || main, purpose: f.purpose, amount: f.amount, description: f.description }
            : { type: 'WITHDRAWAL', fromAccountId: f.from, purpose: 'OWNER_DRAWINGS', amount: f.amount, description: f.description },
      ),
    onSuccess: (r) => {
      toast.success(t('treasury.saved', { number: r.number }));
      for (const k of ['treasury-accounts', 'vouchers', 'financial-accounts']) void qc.invalidateQueries({ queryKey: [k] });
      onClose();
    },
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });
  const option = (a: Account) => (
    <option key={a.id} value={a.id}>
      {a.name} — {formatMoney(a.balance, locale)}
    </option>
  );
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t(f.type === 'TRANSFER' ? 'treasury.transfer' : f.type === 'DEPOSIT' ? 'treasury.deposit' : 'treasury.withdraw')}</DialogTitle>
          {f.type === 'TRANSFER' && <DialogDescription>{t('treasury.transferHint')}</DialogDescription>}
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            setErrors({});
            save.mutate();
          }}
        >
          {f.type !== 'DEPOSIT' && (
            <Field label={t('treasury.from')}>
              <Select value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })}>
                {accounts.map(option)}
              </Select>
            </Field>
          )}
          {f.type !== 'WITHDRAWAL' && (
            <Field label={t('treasury.to')}>
              <Select value={f.type === 'DEPOSIT' ? f.to || main : f.to} onChange={(e) => setF({ ...f, to: e.target.value })}>
                {accounts.filter((a) => f.type !== 'TRANSFER' || a.id !== f.from).map(option)}
              </Select>
            </Field>
          )}
          {f.type === 'DEPOSIT' && (
            <Field label={t('treasury.purpose')}>
              <Select value={f.purpose} onChange={(e) => setF({ ...f, purpose: e.target.value })}>
                <option value="CAPITAL">{t('treasury.CAPITAL')}</option>
                <option value="OTHER_INCOME">{t('treasury.OTHER_INCOME')}</option>
              </Select>
            </Field>
          )}
          {f.type === 'WITHDRAWAL' && <p className="text-sm text-stone-500">{t('treasury.OWNER_DRAWINGS')}</p>}
          <Field label={t('treasury.amount')} error={errors.amount}>
            <Input dir="ltr" inputMode="decimal" autoFocus className="h-11 text-lg" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} required />
          </Field>
          <Field label={t('treasury.description')} error={errors.description}>
            <Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} required />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={save.isPending}>
              {t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function AccountDialog({ account, onClose }: { account?: Account; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [name, setName] = useState(account?.name ?? '');
  const [type, setType] = useState('BANK');
  const save = useMutation({
    mutationFn: () => (account ? api.patch(`/treasury/accounts/${account.id}`, { name }) : api.post('/treasury/accounts', { name, type })),
    onSuccess: () => {
      toast.success(t('common.saved'));
      void qc.invalidateQueries({ queryKey: ['treasury-accounts'] });
      void qc.invalidateQueries({ queryKey: ['financial-accounts'] });
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{account ? t('treasury.rename') : t('treasury.newAccount')}</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Field label={t('treasury.name')}>
            <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} required />
          </Field>
          {!account && (
            <Field label={t('treasury.type')}>
              <Select value={type} onChange={(e) => setType(e.target.value)}>
                {['BANK', 'CASH_BOX', 'E_WALLET', 'INSTAPAY', 'CARD_CLEARING'].map((k) => (
                  <option key={k} value={k}>
                    {t(`cash.${k}` as never)}
                  </option>
                ))}
              </Select>
            </Field>
          )}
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

interface Statement {
  opening: string;
  inflow: string;
  outflow: string;
  total: number;
  items: { id: string; number: string; createdAt: string; type: string; amount: string; balanceAfter: string; description: string | null; userName: string | null }[];
}

function StatementDialog({ account, onClose }: { account: Account; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const q = useQuery({
    queryKey: ['statement', account.id, from, to],
    queryFn: ({ signal }) => api.get<Statement>(`/treasury/accounts/${account.id}/statement?${new URLSearchParams({ ...(from ? { from } : {}), ...(to ? { to } : {}), pageSize: '500' })}`, signal),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-5xl">
        <DialogHeader>
          <DialogTitle>{t('treasury.statementTitle', { name: account.name })}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-wrap items-end gap-3 text-sm">
          <Field label={t('ledger.from')}>
            <Input type="date" dir="ltr" value={from} onChange={(e) => setFrom(e.target.value)} />
          </Field>
          <Field label={t('ledger.to')}>
            <Input type="date" dir="ltr" value={to} onChange={(e) => setTo(e.target.value)} />
          </Field>
          {q.data && (
            <div className="flex gap-4 pb-2">
              {from && <span>{t('treasury.opening')}: <b className="tabular">{formatMoney(q.data.opening, locale)}</b></span>}
              <span className="text-sage">{t('treasury.inflow')}: <b className="tabular">{formatMoney(q.data.inflow, locale)}</b></span>
              <span className="text-red-700">{t('treasury.outflow')}: <b className="tabular">{formatMoney(q.data.outflow, locale)}</b></span>
            </div>
          )}
        </div>
        <div className="max-h-[60vh] overflow-y-auto">
          <Table>
            <thead>
              <Tr className="hover:bg-transparent">
                <Th>{t('treasury.date')}</Th>
                <Th>{t('treasury.type')}</Th>
                <Th>{t('treasury.description')}</Th>
                <Th>{t('treasury.inflow')}</Th>
                <Th>{t('treasury.outflow')}</Th>
                <Th>{t('treasury.balanceAfter')}</Th>
                <Th>{t('treasury.user')}</Th>
              </Tr>
            </thead>
            <tbody>
              {q.data?.items.map((r) => (
                <Tr key={r.id}>
                  <Td className="whitespace-nowrap tabular">{formatDateTime(r.createdAt, locale)}</Td>
                  <Td>{t(`treasury.txn.${r.type}` as never, { defaultValue: r.type })}</Td>
                  <Td className="max-w-72 truncate" title={r.description ?? ''}>
                    {r.description ?? '—'}
                  </Td>
                  <Td className="tabular text-sage">{Number(r.amount) > 0 ? formatMoney(r.amount, locale) : ''}</Td>
                  <Td className="tabular text-red-700">{Number(r.amount) < 0 ? formatMoney(-Number(r.amount), locale) : ''}</Td>
                  <Td className="font-semibold tabular">{formatMoney(r.balanceAfter, locale)}</Td>
                  <Td>{r.userName}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </div>
      </DialogContent>
    </Dialog>
  );
}
