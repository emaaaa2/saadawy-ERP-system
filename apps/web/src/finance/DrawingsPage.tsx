import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast } from '@/auth/auth';
import type { Page } from '@/catalog/types';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Badge, Card, CardContent, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { formatDateTime, type Locale } from '@/i18n';
import { formatMoney } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useTreasuryAccounts } from './TreasuryPage';

/** Box kinds money can be taken out of or put into (card-machine clearing accounts are settled by transfer, not here). */
const TYPES = ['CASH_BOX', 'E_WALLET', 'INSTAPAY', 'BANK'] as const;

interface Row {
  id: string;
  number: string;
  type: 'TRANSFER' | 'DEPOSIT' | 'WITHDRAWAL';
  purpose: string;
  amount: string;
  description: string;
  personName: string | null;
  createdAt: string;
  fromName: string | null;
  toName: string | null;
  fromType: string | null;
  toType: string | null;
  userName: string | null;
}

const cairoToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });

/**
 * "السحب و الإيداع", as in the shop's old system: one form (withdraw or deposit, who, how much, which box, why) and the
 * list of the day's withdrawals and deposits underneath. The box is chosen by its kind first — cash box, e-wallet,
 * InstaPay, bank — so the wallet and InstaPay balances can be taken out or topped up like the drawer.
 */
export function DrawingsPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const accounts = useTreasuryAccounts();
  const active = (accounts.data ?? []).filter((a) => a.status === 'ACTIVE' && (TYPES as readonly string[]).includes(a.type));
  const typesHere = TYPES.filter((k) => active.some((a) => a.type === k));

  // ── form ──
  const [kind, setKind] = useState<'WITHDRAWAL' | 'DEPOSIT'>('WITHDRAWAL');
  const [boxType, setBoxType] = useState<string>('CASH_BOX');
  const [accountId, setAccountId] = useState('');
  const [goesTo, setGoesTo] = useState<'personal' | 'box'>('personal');
  const [toId, setToId] = useState('');
  const [purpose, setPurpose] = useState<'CAPITAL' | 'OTHER_INCOME'>('CAPITAL');
  const [person, setPerson] = useState('');
  const [amount, setAmount] = useState('');
  const [description, setDescription] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const boxes = active.filter((a) => a.type === boxType);
  const box = boxes.find((a) => a.id === accountId) ?? boxes.find((a) => a.isDefault) ?? boxes[0];
  const targets = active.filter((a) => a.id !== box?.id);
  const target = targets.find((a) => a.id === toId) ?? targets.find((a) => a.isDefault) ?? targets[0];
  const transfer = kind === 'WITHDRAWAL' && goesTo === 'box';

  const save = useMutation({
    mutationFn: () => {
      const common = { amount, description: description.trim() || (person.trim() ? `${t(`drawings.${kind}`)} — ${person.trim()}` : ''), personName: person.trim() || null };
      const body = transfer
        ? { type: 'TRANSFER', fromAccountId: box!.id, toAccountId: target!.id, amount, description: common.description }
        : kind === 'WITHDRAWAL'
          ? { type: 'WITHDRAWAL', fromAccountId: box!.id, purpose: 'OWNER_DRAWINGS', ...common }
          : { type: 'DEPOSIT', toAccountId: box!.id, purpose, ...common };
      return api.post<{ number: string }>('/treasury/vouchers', body);
    },
    onSuccess: (r) => {
      toast.success(t('treasury.saved', { number: r.number }));
      setAmount('');
      setDescription('');
      setPerson('');
      setErrors({});
      for (const k of ['treasury-accounts', 'vouchers', 'financial-accounts', 'drawings']) void qc.invalidateQueries({ queryKey: [k] });
    },
    onError: (e) => setErrors(errorToast(e, t('common.error')) ?? {}),
  });

  // ── list (today by default, like the old screen) ──
  const [params, setParams] = useSearchParams();
  const f = { from: params.get('from') ?? cairoToday(), to: params.get('to') ?? cairoToday(), kind: params.get('kind') ?? '', accountType: params.get('accountType') ?? '', page: params.get('page') ?? '1' };
  const set = (k: string, v: string) => {
    const n = new URLSearchParams(params);
    n.set(k, v);
    if (k !== 'page') n.delete('page');
    setParams(n, { replace: true });
  };
  const qs = new URLSearchParams({ type: f.kind || 'DEPOSIT,WITHDRAWAL', from: f.from, to: f.to, page: f.page, pageSize: '50', ...(f.accountType ? { accountType: f.accountType } : {}) });
  const list = useQuery({
    queryKey: ['drawings', qs.toString()],
    queryFn: ({ signal }) => api.get<Page<Row> & { totals: { deposits: string; withdrawals: string } }>(`/treasury/vouchers?${qs}`, signal),
    placeholderData: keepPreviousData,
  });
  const page = Number(f.page);
  const pages = Math.max(1, Math.ceil((list.data?.total ?? 0) / 50));
  const isToday = f.from === cairoToday() && f.to === cairoToday();

  return (
    <div className="mx-auto grid max-w-7xl gap-4">
      <PageHeader title={t('drawings.title')} subtitle={t('drawings.subtitle')} />
      <Card>
        <CardContent className="pt-5">
          <form
            className="grid gap-3 md:grid-cols-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (!box || (transfer && !target)) return;
              setErrors({});
              save.mutate();
            }}
          >
            <Field label={t('drawings.kind')}>
              <Select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
                <option value="WITHDRAWAL">{t('drawings.WITHDRAWAL')}</option>
                <option value="DEPOSIT">{t('drawings.DEPOSIT')}</option>
              </Select>
            </Field>
            <Field label={t('drawings.accountType')}>
              <Select
                value={boxType}
                onChange={(e) => {
                  setBoxType(e.target.value);
                  setAccountId('');
                }}
              >
                {(typesHere.length ? typesHere : TYPES).map((k) => (
                  <option key={k} value={k}>
                    {t(`cash.${k}` as never)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={t('drawings.account')}>
              <Select value={box?.id ?? ''} onChange={(e) => setAccountId(e.target.value)} disabled={!boxes.length}>
                {boxes.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name} — {formatMoney(a.balance, locale)}
                  </option>
                ))}
              </Select>
            </Field>
            {kind === 'WITHDRAWAL' ? (
              <Field label={t('drawings.goesTo')}>
                <Select value={goesTo} onChange={(e) => setGoesTo(e.target.value as typeof goesTo)}>
                  <option value="personal">{t('drawings.personal')}</option>
                  <option value="box">{t('drawings.toBox')}</option>
                </Select>
              </Field>
            ) : (
              <Field label={t('drawings.depositKind')}>
                <Select value={purpose} onChange={(e) => setPurpose(e.target.value as typeof purpose)}>
                  <option value="CAPITAL">{t('treasury.CAPITAL')}</option>
                  <option value="OTHER_INCOME">{t('treasury.OTHER_INCOME')}</option>
                </Select>
              </Field>
            )}
            {transfer ? (
              <Field label={t('drawings.toAccount')} hint={t('drawings.toBoxHint')}>
                <Select value={target?.id ?? ''} onChange={(e) => setToId(e.target.value)}>
                  {targets.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} ({t(`cash.${a.type}` as never)})
                    </option>
                  ))}
                </Select>
              </Field>
            ) : (
              <Field label={t('drawings.person')} error={errors.personName}>
                <Input value={person} onChange={(e) => setPerson(e.target.value)} maxLength={80} />
              </Field>
            )}
            <Field label={t('drawings.amount')} error={errors.amount}>
              <Input dir="ltr" inputMode="decimal" className="text-lg" value={amount} onChange={(e) => setAmount(e.target.value)} required />
            </Field>
            <div className="md:col-span-2">
              <Field label={t('drawings.description')} error={errors.description}>
                <Input value={description} onChange={(e) => setDescription(e.target.value)} required={!person.trim() || transfer} minLength={3} />
              </Field>
            </div>
            <div className="flex items-end">
              <Button type="submit" className="w-full" disabled={save.isPending || !box}>
                {t('drawings.add')}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      <Card>
        <div className="flex flex-wrap items-end gap-2 border-b border-stone-200 p-3">
          <h2 className="me-auto font-semibold">{isToday ? t('drawings.today') : t('drawings.list')}</h2>
          <Field label={t('drawings.from')}>
            <Input type="date" dir="ltr" value={f.from} onChange={(e) => set('from', e.target.value)} />
          </Field>
          <Field label={t('drawings.to')}>
            <Input type="date" dir="ltr" value={f.to} onChange={(e) => set('to', e.target.value)} />
          </Field>
          <Field label={t('drawings.kind')}>
            <Select value={f.kind} onChange={(e) => set('kind', e.target.value)}>
              <option value="">{t('drawings.all')}</option>
              <option value="WITHDRAWAL">{t('drawings.WITHDRAWAL')}</option>
              <option value="DEPOSIT">{t('drawings.DEPOSIT')}</option>
              <option value="TRANSFER">{t('drawings.TRANSFER')}</option>
            </Select>
          </Field>
          <Field label={t('drawings.accountType')}>
            <Select value={f.accountType} onChange={(e) => set('accountType', e.target.value)}>
              <option value="">{t('drawings.allTypes')}</option>
              {TYPES.map((k) => (
                <option key={k} value={k}>
                  {t(`cash.${k}` as never)}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <div className="flex flex-wrap gap-4 border-b border-stone-200 px-3 py-2 text-sm">
          <span>
            {t('drawings.totalDeposits')}: <b className="tabular text-sage">{formatMoney(list.data?.totals.deposits, locale)}</b>
          </span>
          <span>
            {t('drawings.totalWithdrawals')}: <b className="tabular text-red-700">{formatMoney(list.data?.totals.withdrawals, locale)}</b>
          </span>
          <span className="text-stone-500">{t('common.total', { count: list.data?.total ?? 0 })}</span>
        </div>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th>{t('drawings.number')}</Th>
              <Th>{t('drawings.date')}</Th>
              <Th>{t('drawings.kind')}</Th>
              <Th>{t('drawings.person')}</Th>
              <Th>{t('drawings.account')}</Th>
              <Th>{t('drawings.amount')}</Th>
              <Th>{t('drawings.description')}</Th>
              <Th>{t('drawings.user')}</Th>
            </Tr>
          </thead>
          <tbody>
            {list.data?.items.map((r) => {
              const boxName = r.type === 'DEPOSIT' ? r.toName : r.type === 'WITHDRAWAL' ? r.fromName : `${r.fromName} ← ${r.toName}`;
              const boxKind = r.type === 'DEPOSIT' ? r.toType : r.fromType;
              return (
                <Tr key={r.id}>
                  <Td dir="ltr" className="whitespace-nowrap text-start font-medium tabular">{r.number}</Td>
                  <Td className="whitespace-nowrap tabular">{formatDateTime(r.createdAt, locale)}</Td>
                  <Td>
                    <Badge tone={r.type === 'DEPOSIT' ? 'success' : r.type === 'WITHDRAWAL' ? 'danger' : 'muted'}>{t(`drawings.${r.type}`)}</Badge>
                  </Td>
                  <Td>{r.personName ?? '—'}</Td>
                  <Td>
                    {boxName}
                    {boxKind && <div className="text-xs text-stone-500">{t(`cash.${boxKind}` as never)}</div>}
                  </Td>
                  <Td className={cn('font-semibold tabular', r.type === 'DEPOSIT' ? 'text-sage' : r.type === 'WITHDRAWAL' ? 'text-red-700' : '')}>{formatMoney(r.amount, locale)}</Td>
                  <Td className="max-w-64 truncate" title={r.description}>
                    {r.description}
                  </Td>
                  <Td>{r.userName}</Td>
                </Tr>
              );
            })}
          </tbody>
        </Table>
        {list.data?.items.length === 0 && <p className="p-6 text-center text-sm text-stone-500">{t('common.none')}</p>}
        {pages > 1 && (
          <div className="flex items-center justify-between border-t border-stone-200 p-3 text-sm">
            <span className="text-stone-500">{t('common.page', { page, pages })}</span>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => set('page', String(page - 1))}>
                {t('common.previous')}
              </Button>
              <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => set('page', String(page + 1))}>
                {t('common.next')}
              </Button>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
