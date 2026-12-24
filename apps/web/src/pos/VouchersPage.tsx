import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, Copy, Plus, Ticket } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { api, ApiError } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { formatDateTime, type Locale } from '@/i18n';
import { formatDate, formatMoney } from '@/lib/format';
import { defaultVoucherExpiry, type PurchaseVoucher } from './types';

type Status = PurchaseVoucher['status'];
const TONE: Record<Status, 'success' | 'muted' | 'warning' | 'danger'> = { ACTIVE: 'success', USED: 'muted', EXPIRED: 'warning', CANCELLED: 'danger' };
const PAGE_SIZE = 50;

interface VoucherPage {
  items: PurchaseVoucher[];
  total: number;
  page: number;
  pageSize: number;
  byStatus: { status: Status; count: number; amount: string }[];
}

/**
 * Purchase vouchers (owner's spec): every voucher — issued on a return or by the shop — with its customer, value,
 * code, dates and status (active / used / expired / cancelled). Managers issue and cancel; the till only uses them.
 */
export function VouchersPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const { can } = useAuth();
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const f = Object.fromEntries(['q', 'status', 'source', 'from', 'to', 'page'].map((k) => [k, params.get(k) ?? '']));
  const set = (k: string, v: string) => {
    const n = new URLSearchParams(params);
    if (v) n.set(k, v);
    else n.delete(k);
    if (k !== 'page') n.delete('page');
    setParams(n, { replace: true });
  };
  const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v) as [string, string][]);
  qs.set('pageSize', String(PAGE_SIZE));
  const list = useQuery({
    queryKey: ['vouchers', qs.toString()],
    queryFn: ({ signal }) => api.get<VoucherPage>(`/vouchers?${qs}`, signal),
    placeholderData: keepPreviousData,
  });
  const page = Number(f.page || 1);
  const pages = Math.max(1, Math.ceil((list.data?.total ?? 0) / PAGE_SIZE));
  const [issuing, setIssuing] = useState(false);
  const [cancelling, setCancelling] = useState<PurchaseVoucher | null>(null);
  const manage = can('sales.voucher.manage');
  const refresh = () => void qc.invalidateQueries({ queryKey: ['vouchers'] });
  const sumOf = (s: Status) => list.data?.byStatus.find((b) => b.status === s);

  return (
    <div className="mx-auto max-w-7xl">
      <PageHeader
        title={t('vouchers.title')}
        subtitle={t('vouchers.subtitle')}
        actions={
          manage && (
            <Button onClick={() => setIssuing(true)}>
              <Plus />
              {t('vouchers.issue')}
            </Button>
          )
        }
      />

      <div className="mb-4 grid grid-cols-2 gap-2 md:grid-cols-4">
        {(['ACTIVE', 'USED', 'EXPIRED', 'CANCELLED'] as const).map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => set('status', f.status === s ? '' : s)}
            className={`rounded-xl border p-3 text-start transition hover:bg-tint/30 ${f.status === s ? 'border-gold bg-gold/10' : 'border-stone-200 bg-surface'}`}
          >
            <p className="text-xs text-stone-500">{t(`vouchers.status_${s}`)}</p>
            <p className="text-xl font-bold tabular">{formatMoney(sumOf(s)?.amount ?? 0, locale)}</p>
            <p className="text-xs text-stone-500">{t('vouchers.count', { count: sumOf(s)?.count ?? 0 })}</p>
          </button>
        ))}
      </div>

      <Card>
        <CardContent className="flex flex-wrap items-start gap-3 border-b border-stone-200 pt-4">
          <Field label={t('vouchers.searchLabel')}>
            <Input
              className="w-72 max-w-full"
              placeholder={t('vouchers.search')}
              defaultValue={f.q}
              onBlur={(e) => set('q', e.target.value.trim())}
              onKeyDown={(e) => e.key === 'Enter' && set('q', (e.target as HTMLInputElement).value.trim())}
            />
          </Field>
          <Field label={t('vouchers.status')}>
            <Select className="w-36" value={f.status} onChange={(e) => set('status', e.target.value)}>
              <option value="">{t('vouchers.allStatuses')}</option>
              {(['ACTIVE', 'USED', 'EXPIRED', 'CANCELLED'] as const).map((s) => (
                <option key={s} value={s}>
                  {t(`vouchers.status_${s}`)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t('vouchers.source')}>
            <Select className="w-36" value={f.source} onChange={(e) => set('source', e.target.value)}>
              <option value="">{t('vouchers.allSources')}</option>
              <option value="RETURN">{t('vouchers.source_RETURN')}</option>
              <option value="MANUAL">{t('vouchers.source_MANUAL')}</option>
            </Select>
          </Field>
          <Field label={t('vouchers.issuedFrom')}>
            <Input type="date" dir="ltr" className="w-40" value={f.from} max={f.to || undefined} onChange={(e) => set('from', e.target.value)} />
          </Field>
          <Field label={t('vouchers.to')}>
            <Input type="date" dir="ltr" className="w-40" value={f.to} min={f.from || undefined} onChange={(e) => set('to', e.target.value)} />
          </Field>
          {(f.q || f.status || f.source || f.from || f.to) && (
            <Button variant="ghost" size="sm" className="mt-6" onClick={() => setParams({}, { replace: true })}>
              {t('vouchers.clearFilters')}
            </Button>
          )}
        </CardContent>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent [&>th]:whitespace-nowrap">
              <Th>{t('vouchers.code')}</Th>
              <Th>{t('vouchers.customer')}</Th>
              <Th>{t('vouchers.amount')}</Th>
              <Th>{t('vouchers.issuedAt')}</Th>
              <Th>{t('vouchers.expiresAt')}</Th>
              <Th>{t('vouchers.source')}</Th>
              <Th>{t('vouchers.status')}</Th>
              <Th>{t('vouchers.usage')}</Th>
              <Th />
            </Tr>
          </thead>
          <tbody>
            {list.data?.items.map((v) => (
              <Tr key={v.id}>
                <Td dir="ltr" className="whitespace-nowrap text-start">
                  <span className="font-mono font-medium">{v.code}</span>
                  <button
                    type="button"
                    aria-label={t('vouchers.copy')}
                    className="ms-1 align-middle text-stone-400 hover:text-gold"
                    onClick={() => void navigator.clipboard?.writeText(v.code).then(() => toast.success(t('vouchers.copied')))}
                  >
                    <Copy className="size-3.5" />
                  </button>
                </Td>
                <Td>
                  <div>{v.customerName}</div>
                  {v.customerPhone && <div dir="ltr" className="text-start text-xs text-stone-500 tabular">0{v.customerPhone.slice(2)}</div>}
                </Td>
                <Td className="font-semibold tabular">{formatMoney(v.amount, locale)}</Td>
                <Td className="whitespace-nowrap text-xs tabular">{formatDateTime(v.issuedAt, locale)}</Td>
                <Td className="whitespace-nowrap text-xs tabular">{formatDate(v.expiresAt, locale)}</Td>
                <Td className="whitespace-nowrap text-xs">{t(`vouchers.source_${v.source}`)}</Td>
                <Td>
                  <Badge tone={TONE[v.status]}>{t(`vouchers.status_${v.status}`)}</Badge>
                </Td>
                <Td className="text-xs">
                  {v.status === 'USED' && (v.usedOn || v.usedOnOrder) ? (
                    <>
                      <Link to={v.usedOn ? `/invoices/${v.usedOn.id}` : `/orders/${v.usedOnOrder!.id}`} className="text-gold hover:underline">
                        {v.usedOn ? t('vouchers.usedOn', { number: v.usedOn.number }) : t('vouchers.usedOnOrder', { number: v.usedOnOrder!.number })}
                      </Link>
                      <div className="text-stone-500">
                        {formatMoney(v.usedAmount, locale)}
                        {Number(v.forfeitedAmount) > 0 && ` · ${t('vouchers.forfeited', { amount: formatMoney(v.forfeitedAmount, locale) })}`}
                      </div>
                    </>
                  ) : v.status === 'CANCELLED' ? (
                    <span className="text-stone-500" title={v.closeReason ?? ''}>{v.closeReason}</span>
                  ) : (
                    v.notes && <span className="text-stone-500">{v.notes}</span>
                  )}
                </Td>
                <Td>
                  {manage && v.status === 'ACTIVE' && (
                    <Button variant="ghost" size="sm" className="text-red-700" onClick={() => setCancelling(v)}>
                      <Ban />
                      {t('vouchers.cancel')}
                    </Button>
                  )}
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
        {list.data?.items.length === 0 && (
          <p className="flex flex-col items-center gap-2 p-8 text-center text-sm text-stone-500">
            <Ticket className="size-8 text-stone-300" />
            {t('vouchers.none')}
          </p>
        )}
        <div className="flex items-center justify-between border-t border-stone-200 p-3 text-sm">
          <span className="text-stone-500">
            {t('common.page', { page, pages })} · {t('common.total', { count: list.data?.total ?? 0 })}
          </span>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => set('page', String(page - 1))}>
              {t('common.previous')}
            </Button>
            <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => set('page', String(page + 1))}>
              {t('common.next')}
            </Button>
          </div>
        </div>
      </Card>

      {issuing && <IssueDialog onClose={() => setIssuing(false)} onDone={refresh} />}
      {cancelling && <CancelVoucherDialog voucher={cancelling} onClose={() => setCancelling(null)} onDone={refresh} />}
    </div>
  );
}

function IssueDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [amount, setAmount] = useState('');
  const [expiresAt, setExpiresAt] = useState(defaultVoucherExpiry);
  const [notes, setNotes] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: () => api.post<PurchaseVoucher>('/vouchers', { customer: { name, phone: phone || null }, amount, expiresAt, notes: notes || null }),
    onSuccess: (v) => {
      toast.success(t('vouchers.issued', { code: v.code, amount: formatMoney(v.amount, locale) }), { duration: 15_000 });
      onDone();
      onClose();
    },
    onError: (e) => {
      if (e instanceof ApiError && e.fields) setErrors(e.fields);
      errorToast(e, t('common.error'));
    },
  });
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('vouchers.issue')}</DialogTitle>
          <DialogDescription>{t('vouchers.issueHint')}</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t('vouchers.customerName')} error={errors['customer.name']}>
              <Input value={name} onChange={(e) => setName(e.target.value)} required minLength={2} autoFocus />
            </Field>
            <Field label={t('vouchers.phone')} error={errors['customer.phone']}>
              <Input dir="ltr" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="01XXXXXXXXX" />
            </Field>
            <Field label={t('vouchers.amount')} error={errors.amount}>
              <Input dir="ltr" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} required />
            </Field>
            <Field label={t('vouchers.expiresAt')} error={errors.expiresAt}>
              <Input type="date" dir="ltr" min={today} value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} required />
            </Field>
          </div>
          <Field label={t('vouchers.notes')}>
            <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={t('vouchers.notesHint')} />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={save.isPending || name.trim().length < 2 || !(Number(amount) > 0) || !expiresAt}>
              <Ticket />
              {t('vouchers.issue')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function CancelVoucherDialog({ voucher, onClose, onDone }: { voucher: PurchaseVoucher; onClose: () => void; onDone: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const [reason, setReason] = useState('');
  const save = useMutation({
    mutationFn: () => api.post(`/vouchers/${voucher.id}/cancel`, { reason }),
    onSuccess: () => {
      toast.success(t('vouchers.cancelled', { code: voucher.code }));
      onDone();
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('vouchers.cancelTitle', { code: voucher.code })}</DialogTitle>
          <DialogDescription>{t('vouchers.cancelHint', { amount: formatMoney(voucher.amount, locale), name: voucher.customerName })}</DialogDescription>
        </DialogHeader>
        <Field label={t('vouchers.cancelReason')}>
          <Input value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />
        </Field>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button variant="destructive" disabled={save.isPending || reason.trim().length < 3} onClick={() => save.mutate()}>
            <Ban />
            {t('vouchers.cancel')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
