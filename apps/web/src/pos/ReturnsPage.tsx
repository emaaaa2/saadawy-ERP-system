import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Undo2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast } from '@/auth/auth';
import type { Page } from '@/catalog/types';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Badge, Card, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { formatDateTime, type Locale } from '@/i18n';
import { formatMoney } from '@/lib/format';

type Kind = 'FULL' | 'PARTIAL' | 'EXCHANGE' | 'CANCEL';

interface ReturnRow {
  id: string;
  number: string;
  createdAt: string;
  kind: Kind;
  reason: string;
  refundTotal: string;
  cashRefund: string;
  exchangeCredit: string;
  refundMethod: { nameAr: string; nameEn: string } | null;
  invoice: { id: string; number: string; customerName: string | null; customerPhone: string | null };
  pieces: number;
  itemNames: string[];
  createdByName: string | null;
}

const KIND_TONE: Record<Kind, 'warning' | 'danger' | 'default' | 'muted'> = { FULL: 'warning', PARTIAL: 'muted', EXCHANGE: 'default', CANCEL: 'danger' };

/** Finds the invoice the cashier typed or scanned: the exact number, else the one invoice whose number ends with those digits. */
async function findInvoice(input: string) {
  const res = await api.get<Page<{ id: string; number: string }>>(`/invoices?q=${encodeURIComponent(input)}&pageSize=20`);
  const exact = res.items.find((i) => i.number.toLowerCase() === input.toLowerCase());
  if (exact) return exact;
  if (/^\d+$/.test(input)) {
    const byDigits = res.items.filter((i) => Number(i.number.match(/(\d+)$/)?.[1]) === Number(input));
    if (byDigits.length === 1) return byDigits[0];
    if (byDigits.length > 1) return 'many' as const;
  }
  return res.items.length === 1 ? res.items[0] : res.items.length ? ('many' as const) : null;
}

export function ReturnsPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const f = Object.fromEntries(['q', 'kind', 'from', 'to', 'page'].map((k) => [k, params.get(k) ?? '']));
  const set = (k: string, v: string) => {
    const n = new URLSearchParams(params);
    if (v) n.set(k, v);
    else n.delete(k);
    if (k !== 'page') n.delete('page');
    setParams(n, { replace: true });
  };
  const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v) as [string, string][]);
  const list = useQuery({
    queryKey: ['returns', qs.toString()],
    queryFn: ({ signal }) => api.get<Page<ReturnRow> & { totals: { refund: string; cash: string } }>(`/returns?${qs}`, signal),
    placeholderData: keepPreviousData,
  });
  const page = Number(f.page || 1);
  const pages = Math.max(1, Math.ceil((list.data?.total ?? 0) / 25));

  const [invoiceNo, setInvoiceNo] = useState('');
  const [finding, setFinding] = useState(false);
  const openInvoice = async () => {
    const v = invoiceNo.trim();
    if (!v || finding) return;
    setFinding(true);
    try {
      const inv = await findInvoice(v);
      if (!inv) toast.error(t('returnsList.notFound'));
      else if (inv === 'many') toast.error(t('returnsList.many'));
      else navigate(`/invoices/${inv.id}?return=1`);
    } catch (e) {
      errorToast(e, t('common.error'));
    } finally {
      setFinding(false);
    }
  };

  return (
    <div className="mx-auto max-w-7xl">
      <PageHeader title={t('returnsList.title')} subtitle={t('returnsList.subtitle')} />

      <Card className="mb-4 p-3">
        <div className="mb-2 flex items-center gap-2 font-semibold">
          <Undo2 className="size-4" />
          {t('returnsList.newReturn')}
        </div>
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void openInvoice();
          }}
        >
          <Input
            className="max-w-xs"
            dir="ltr"
            autoFocus
            aria-label={t('returnsList.invoiceNumber')}
            placeholder={t('returnsList.invoiceNumber')}
            value={invoiceNo}
            onChange={(e) => setInvoiceNo(e.target.value)}
          />
          <Button type="submit" disabled={!invoiceNo.trim() || finding}>
            {t('returnsList.open')}
          </Button>
          <span className="text-xs text-stone-500">{t('returnsList.newReturnHint')}</span>
        </form>
      </Card>

      <Card>
        <div className="grid gap-2 border-b border-stone-200 p-3 md:grid-cols-5">
          <Input className="md:col-span-2" placeholder={t('returnsList.search')} defaultValue={f.q} onBlur={(e) => set('q', e.target.value.trim())} onKeyDown={(e) => e.key === 'Enter' && set('q', (e.target as HTMLInputElement).value.trim())} />
          <Select value={f.kind} onChange={(e) => set('kind', e.target.value)} aria-label={t('returnsList.kind')}>
            <option value="">{t('returnsList.allKinds')}</option>
            {(['PARTIAL', 'FULL', 'EXCHANGE', 'CANCEL'] as const).map((k) => (
              <option key={k} value={k}>
                {t(`returnsList.${k}`)}
              </option>
            ))}
          </Select>
          <Input type="date" dir="ltr" value={f.from} onChange={(e) => set('from', e.target.value)} />
          <Input type="date" dir="ltr" value={f.to} onChange={(e) => set('to', e.target.value)} />
        </div>
        <div className="flex flex-wrap gap-4 border-b border-stone-200 px-3 py-2 text-sm">
          <span>
            {t('returnsList.totalRefund')}: <b className="tabular text-red-700">{formatMoney(list.data?.totals.refund, locale)}</b>
          </span>
          <span>
            {t('returnsList.totalCash')}: <b className="tabular">{formatMoney(list.data?.totals.cash, locale)}</b>
          </span>
          <span className="text-stone-500">{t('common.total', { count: list.data?.total ?? 0 })}</span>
        </div>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th>{t('returnsList.number')}</Th>
              <Th>{t('returnsList.date')}</Th>
              <Th>{t('returnsList.invoice')}</Th>
              <Th>{t('returnsList.customer')}</Th>
              <Th>{t('returnsList.items')}</Th>
              <Th>{t('returnsList.kind')}</Th>
              <Th>{t('returnsList.refund')}</Th>
              <Th>{t('returnsList.cashBack')}</Th>
              <Th>{t('returnsList.reason')}</Th>
              <Th>{t('returnsList.by')}</Th>
            </Tr>
          </thead>
          <tbody>
            {list.data?.items.map((r) => (
              <Tr key={r.id} className="cursor-pointer" onClick={() => navigate(`/invoices/${r.invoice.id}`)}>
                <Td dir="ltr" className="text-start font-medium tabular">{r.number}</Td>
                <Td className="whitespace-nowrap tabular">{formatDateTime(r.createdAt, locale)}</Td>
                <Td dir="ltr" className="text-start tabular">{r.invoice.number}</Td>
                <Td>{r.invoice.customerName ?? '—'}</Td>
                <Td className="max-w-64">
                  <div className="truncate text-xs" title={r.itemNames.join('، ')}>{r.itemNames.join('، ')}</div>
                  <div className="text-xs text-stone-500">{t('returnsList.pieces', { count: r.pieces })}</div>
                </Td>
                <Td>
                  <Badge tone={KIND_TONE[r.kind]}>{t(`returnsList.${r.kind}`)}</Badge>
                </Td>
                <Td className="font-semibold tabular text-red-700">{formatMoney(r.refundTotal, locale)}</Td>
                <Td className="tabular">
                  {Number(r.cashRefund) > 0 ? (
                    <>
                      {formatMoney(r.cashRefund, locale)}
                      <div className="text-xs text-stone-500">{r.refundMethod ? (locale === 'en' ? r.refundMethod.nameEn : r.refundMethod.nameAr) : t('returnsList.cash')}</div>
                    </>
                  ) : (
                    '—'
                  )}
                </Td>
                <Td className="max-w-48 truncate text-xs" title={r.reason}>{r.reason}</Td>
                <Td>{r.createdByName ?? '—'}</Td>
              </Tr>
            ))}
          </tbody>
        </Table>
        {list.data?.items.length === 0 && <p className="p-6 text-center text-sm text-stone-500">{t('common.none')}</p>}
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
      </Card>
    </div>
  );
}
