import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeftRight, FileText, MinusCircle, Pencil, PlusCircle, Power } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast } from '@/auth/auth';
import type { Page } from '@/catalog/types';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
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

export function TreasuryPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const accounts = useTreasuryAccounts();
  const [tab, setTab] = useState<'accounts' | 'vouchers'>('accounts');
  const [voucher, setVoucher] = useState<{ type: Voucher['type']; from?: string; to?: string } | null>(null);
  const [creating, setCreating] = useState(false);
  const [statementOf, setStatementOf] = useState<Account | null>(null);
  const [renaming, setRenaming] = useState<Account | null>(null);
  const vouchers = useQuery({ queryKey: ['vouchers'], queryFn: ({ signal }) => api.get<Page<Voucher>>('/treasury/vouchers?pageSize=100', signal), enabled: tab === 'vouchers' });
  const toggle = useMutation({
    mutationFn: (a: Account) => api.patch(`/treasury/accounts/${a.id}`, { status: a.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE' }),
    onSuccess: () => {
      toast.success(t('common.saved'));
      void qc.invalidateQueries({ queryKey: ['treasury-accounts'] });
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  const total = (accounts.data ?? []).filter((a) => a.status === 'ACTIVE').reduce((s, a) => s + Number(a.balance), 0);

  return (
    <div className="mx-auto grid max-w-7xl gap-4">
      <PageHeader
        title={t('treasury.title')}
        subtitle={t('treasury.subtitle')}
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
      <Card>
        <CardContent className="flex items-center justify-between pt-5">
          <span className="text-stone-500">{t('treasury.totalCash')}</span>
          <span className="text-2xl font-bold tabular">{formatMoney(total, locale)}</span>
        </CardContent>
      </Card>
      <div className="flex gap-1 overflow-x-auto border-b border-stone-200">
        {(['accounts', 'vouchers'] as const).map((k) => (
          <button key={k} onClick={() => setTab(k)} className={cn('-mb-px shrink-0 whitespace-nowrap border-b-2 px-4 py-2 text-sm', tab === k ? 'border-gold font-semibold' : 'border-transparent text-stone-500 hover:text-ink')}>
            {t(k === 'accounts' ? 'treasury.title' : 'treasury.vouchers')}
          </button>
        ))}
      </div>
      {tab === 'accounts' && (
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
                <Th>{t('treasury.branch')}</Th>
                <Th>{t('treasury.ledgerCode')}</Th>
                <Th>{t('treasury.linkedTo')}</Th>
                <Th>{t('treasury.balance')}</Th>
                <Th />
              </Tr>
            </thead>
            <tbody>
              {accounts.data?.map((a) => (
                <Tr key={a.id} className={a.status !== 'ACTIVE' ? 'opacity-50' : ''}>
                  <Td className="font-medium">
                    {a.name} {a.isDefault && <Badge tone="success">{t('cash.main')}</Badge>} {a.status !== 'ACTIVE' && <Badge tone="muted">{t('treasury.inactive')}</Badge>}
                  </Td>
                  <Td>{t(`cash.${a.type}` as never, { defaultValue: a.type })}</Td>
                  <Td className="text-stone-500">{a.branch?.nameAr ?? '—'}</Td>
                  <Td className="tabular text-stone-500">{a.ledgerCode}</Td>
                  <Td className="text-xs text-stone-500">{a.devices.map((d) => d.code).join('، ') || '—'}</Td>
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
          </Table>
        </Card>
      )}
      {tab === 'vouchers' && (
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
      {voucher && <VoucherDialog initial={voucher} accounts={(accounts.data ?? []).filter((a) => a.status === 'ACTIVE')} onClose={() => setVoucher(null)} />}
      {creating && <AccountDialog onClose={() => setCreating(false)} />}
      {renaming && <AccountDialog account={renaming} onClose={() => setRenaming(null)} />}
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
