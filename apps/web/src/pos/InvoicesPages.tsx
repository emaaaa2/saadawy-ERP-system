import { printWhenReady } from '@/components/PrintArea';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, Pencil, Printer, Undo2, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { api, ApiError, boundDevice } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import { ProductPicker, type Picked } from '@/catalog/ProductPicker';
import { nameOf, variantLabel, type Page } from '@/catalog/types';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, Checkbox, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { formatDateTime, type Locale } from '@/i18n';
import { formatMoney } from '@/lib/format';
import { cn } from '@/lib/utils';
import { ApprovalDialog, type OverridePermission } from './ApprovalDialog';
import { ReceiptPrintArea, ReceiptView } from './Receipt';
import { defaultVoucherExpiry, newKey, usePaymentMethods, useReceiptSettings, type Invoice } from './types';

interface InvoiceRow {
  id: string;
  number: string;
  postedAt: string;
  status: 'POSTED' | 'CANCELLED';
  customerName: string | null;
  customerPhone: string | null;
  grandTotal: string;
  returnedTotal: string;
  createdByName: string | null;
  device: { code: string } | null;
  payments: { amount: string; method: { nameAr: string; nameEn: string; kind: string } }[];
}

export function InvoicesPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const navigate = useNavigate();
  const methods = usePaymentMethods();
  const [params, setParams] = useSearchParams();
  const f = Object.fromEntries(['q', 'status', 'methodId', 'from', 'to', 'page'].map((k) => [k, params.get(k) ?? '']));
  const set = (k: string, v: string) => {
    const n = new URLSearchParams(params);
    if (v) n.set(k, v);
    else n.delete(k);
    if (k !== 'page') n.delete('page');
    setParams(n, { replace: true });
  };
  const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v) as [string, string][]);
  const list = useQuery({
    queryKey: ['invoices', qs.toString()],
    queryFn: ({ signal }) => api.get<Page<InvoiceRow> & { totals: { sales: string; returns: string } }>(`/invoices?${qs}`, signal),
    placeholderData: keepPreviousData,
  });
  const page = Number(f.page || 1);
  const pages = Math.max(1, Math.ceil((list.data?.total ?? 0) / 25));
  return (
    <div className="mx-auto max-w-7xl">
      <PageHeader title={t('invoices.title')} subtitle={t('invoices.subtitle')} />
      <Card>
        <div className="grid gap-2 border-b border-stone-200 p-3 md:grid-cols-6">
          <Input className="md:col-span-2" placeholder={t('invoices.search')} defaultValue={f.q} onBlur={(e) => set('q', e.target.value.trim())} onKeyDown={(e) => e.key === 'Enter' && set('q', (e.target as HTMLInputElement).value.trim())} />
          <Select value={f.status} onChange={(e) => set('status', e.target.value)}>
            <option value="">{t('invoices.allStatuses')}</option>
            <option value="POSTED">{t('invoices.POSTED')}</option>
            <option value="CANCELLED">{t('invoices.CANCELLED')}</option>
          </Select>
          <Select value={f.methodId} onChange={(e) => set('methodId', e.target.value)}>
            <option value="">{t('invoices.allMethods')}</option>
            {methods.data?.map((m) => (
              <option key={m.id} value={m.id}>
                {locale === 'en' ? m.nameEn : m.nameAr}
              </option>
            ))}
          </Select>
          <Input type="date" dir="ltr" value={f.from} onChange={(e) => set('from', e.target.value)} />
          <Input type="date" dir="ltr" value={f.to} onChange={(e) => set('to', e.target.value)} />
        </div>
        <div className="flex flex-wrap gap-4 border-b border-stone-200 px-3 py-2 text-sm">
          <span>
            {t('invoices.totalSales')}: <b className="tabular">{formatMoney(list.data?.totals.sales, locale)}</b>
          </span>
          <span>
            {t('invoices.totalReturns')}: <b className="tabular text-red-700">{formatMoney(list.data?.totals.returns, locale)}</b>
          </span>
          <span className="text-stone-500">{t('common.total', { count: list.data?.total ?? 0 })}</span>
        </div>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th>{t('invoices.number')}</Th>
              <Th>{t('invoices.date')}</Th>
              <Th>{t('invoices.customer')}</Th>
              <Th>{t('invoices.cashier')}</Th>
              <Th>{t('invoices.device')}</Th>
              <Th>{t('invoices.payments')}</Th>
              <Th>{t('invoices.total')}</Th>
              <Th>{t('invoices.returned')}</Th>
              <Th>{t('invoices.status')}</Th>
            </Tr>
          </thead>
          <tbody>
            {list.data?.items.map((i) => (
              <Tr key={i.id} className="cursor-pointer" onClick={() => navigate(`/invoices/${i.id}`)}>
                <Td dir="ltr" className="text-start font-medium tabular">{i.number}</Td>
                <Td className="whitespace-nowrap tabular">{formatDateTime(i.postedAt, locale)}</Td>
                <Td>{i.customerName ?? '—'}</Td>
                <Td>{i.createdByName}</Td>
                <Td>{i.device?.code ?? '—'}</Td>
                <Td className="text-xs">{[...new Set(i.payments.map((p) => (locale === 'en' ? p.method.nameEn : p.method.nameAr)))].join(' + ') || '—'}</Td>
                <Td className="font-semibold tabular">{formatMoney(i.grandTotal, locale)}</Td>
                <Td className={cn('tabular', Number(i.returnedTotal) > 0 && 'text-red-700')}>{Number(i.returnedTotal) > 0 ? formatMoney(i.returnedTotal, locale) : '—'}</Td>
                <Td>
                  <Badge tone={i.status === 'POSTED' ? 'success' : 'danger'}>{t(`invoices.${i.status}`)}</Badge>
                </Td>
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

export function InvoiceDetailPage() {
  const { id } = useParams();
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const settings = useReceiptSettings();
  const { can } = useAuth();
  const [search] = useSearchParams();
  // Coming from a delivered shipping order ("return after delivery"): open the return form at once when possible.
  const [dialog, setDialog] = useState<'return' | 'cancel' | null>(search.get('return') === '1' && boundDevice() ? 'return' : null);
  const q = useQuery({ queryKey: ['invoice', id], queryFn: ({ signal }) => api.get<Invoice>(`/invoices/${id}`, signal) });
  const refresh = () => {
    for (const k of ['invoice', 'invoices', 'pos-current', 'products', 'product', 'order', 'orders']) void qc.invalidateQueries({ queryKey: [k] });
  };
  const reprint = async () => {
    await api.post(`/invoices/${id}/printed`).catch(() => undefined);
    void qc.invalidateQueries({ queryKey: ['invoice', id] });
    void printWhenReady();
  };
  if (!q.data) return <p className="p-6 text-sm text-stone-500">{t('common.loading')}</p>;
  const inv = q.data;
  const canReturn = inv.status === 'POSTED' && inv.items.some((i) => i.returnedQty < i.quantity);
  return (
    <div className="mx-auto grid max-w-7xl gap-4">
      <PageHeader
        title={`${t('invoices.number')} ${inv.number}`}
        subtitle={`${formatDateTime(inv.postedAt, locale)} · ${inv.createdByName ?? ''} · ${inv.device?.code ?? ''} · ${inv.shift?.number ?? ''}${inv.salespersonName ? ` · ${t('pos.salesperson')}: ${inv.salespersonName}` : ''}`}
        actions={
          <div className="flex flex-wrap gap-2">
            <Badge tone={inv.status === 'POSTED' ? 'success' : 'danger'} className="self-center text-sm">
              {t(`invoices.${inv.status}`)}
            </Badge>
            <Button variant="outline" onClick={() => void reprint()}>
              <Printer />
              {t('invoices.reprint')}
            </Button>
            {inv.status === 'POSTED' && inv.channel === 'POS' && can('sales.invoice.edit') && (
              <Button variant="outline" asChild>
                <Link to={`/pos?edit=${encodeURIComponent(inv.number)}`}>
                  <Pencil />
                  {t('invoices.edit')}
                </Link>
              </Button>
            )}
            {canReturn && (
              <Button onClick={() => setDialog('return')} disabled={!boundDevice()}>
                <Undo2 />
                {t('invoices.return')}
              </Button>
            )}
            {canReturn && !boundDevice() && <span className="self-center text-xs text-stone-500">{t('invoices.returnNeedsDevice')}</span>}
            {inv.status === 'POSTED' && (
              <Button variant="ghost" className="text-red-700" onClick={() => setDialog('cancel')} disabled={!boundDevice()}>
                <Ban />
                {t('invoices.cancel')}
              </Button>
            )}
          </div>
        }
      />
      <div className="grid gap-4 lg:grid-cols-[1fr_auto]">
        <div className="grid gap-4">
          <Card>
            <Table>
              <thead>
                <Tr className="hover:bg-transparent">
                  <Th>#</Th>
                  <Th>{t('pos.item')}</Th>
                  <Th>{t('pos.qty')}</Th>
                  <Th>{t('invoices.unitPrice')}</Th>
                  <Th>{t('invoices.lineDiscount')}</Th>
                  <Th>{t('invoices.net')}</Th>
                  {inv.items[0]?.unitCost !== undefined && <Th>{t('invoices.cost')}</Th>}
                  <Th>{t('invoices.returnedQty')}</Th>
                </Tr>
              </thead>
              <tbody>
                {inv.items.map((i) => (
                  <Tr key={i.id}>
                    <Td className="tabular">{i.lineNo}</Td>
                    <Td>{i.nameSnapshot}</Td>
                    <Td className="tabular">{i.quantity}</Td>
                    <Td className="tabular">{formatMoney(i.unitPrice, locale)}</Td>
                    <Td className="tabular">{formatMoney(Number(i.lineDiscount) + Number(i.allocatedInvoiceDiscount), locale)}</Td>
                    <Td className="font-semibold tabular">{formatMoney(i.netTotal, locale)}</Td>
                    {i.unitCost !== undefined && <Td className="tabular text-stone-500">{formatMoney(Number(i.unitCost) * i.quantity, locale)}</Td>}
                    <Td className={cn('tabular', i.returnedQty > 0 && 'text-red-700')}>{i.returnedQty || '—'}</Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          </Card>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {[
              [t('invoices.total'), inv.grandTotal],
              [t('invoices.returned'), inv.returnedTotal],
              ...(inv.profit !== undefined ? [[t('invoices.profit'), inv.profit]] : []),
              [t('invoices.changeDue'), inv.changeDue],
            ].map(([k, v]) => (
              <Card key={k}>
                <CardContent className="pt-4">
                  <p className="text-xs text-stone-500">{k}</p>
                  <p className="mt-1 font-semibold tabular">{formatMoney(v, locale)}</p>
                </CardContent>
              </Card>
            ))}
          </div>
          <Card>
            <CardContent className="grid gap-1 pt-4 text-sm">
              {inv.payments.map((p) => (
                <div key={p.id} className="flex justify-between">
                  <span>
                    {locale === 'en' ? p.method.nameEn : p.method.nameAr}
                    {p.reference && <span className="text-stone-500"> · {p.reference}</span>}
                  </span>
                  <span className="tabular">{formatMoney(p.amount, locale)}</span>
                </div>
              ))}
              {Number(inv.voucherApplied) > 0 && (
                <div className="flex justify-between">
                  <span>
                    {t('vouchers.paidByVoucher')} <span dir="ltr" className="font-mono text-xs">{inv.voucher?.code}</span>
                  </span>
                  <span className="tabular">{formatMoney(inv.voucherApplied, locale)}</span>
                </div>
              )}
              {Number(inv.creditTotal) > 0 && (
                <div className="flex justify-between">
                  <span>{t('invoices.credit')}</span>
                  <span className="tabular">{formatMoney(inv.creditTotal, locale)}</span>
                </div>
              )}
              {inv.discountApprovedByName && <p className="text-xs text-gold">{t('invoices.approvedBy')}: {inv.discountApprovedByName}</p>}
              <p className="text-xs text-stone-500">
                {t('invoices.printCount')}: {inv.printCount}
                {inv.cancelReason && ` · ${inv.cancelReason}`}
              </p>
            </CardContent>
          </Card>
          {inv.edits.length > 0 && <EditHistory edits={inv.edits} />}
          {inv.returns.length > 0 && (
            <Card>
              <Table>
                <thead>
                  <Tr className="hover:bg-transparent">
                    <Th>{t('invoices.returnsTitle')}</Th>
                    <Th>{t('invoices.date')}</Th>
                    <Th>{t('returns.refund')}</Th>
                    <Th>{t('returns.reason')}</Th>
                    <Th>{t('invoices.cashier')}</Th>
                  </Tr>
                </thead>
                <tbody>
                  {inv.returns.map((r) => (
                    <Tr key={r.id}>
                      <Td dir="ltr" className="text-start tabular">{r.number}</Td>
                      <Td className="whitespace-nowrap tabular">{formatDateTime(r.createdAt, locale)}</Td>
                      <Td className="tabular">{formatMoney(r.refundTotal, locale)}</Td>
                      <Td>{r.reason}</Td>
                      <Td>{r.createdByName}</Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
            </Card>
          )}
        </div>
        {settings.data && (
          <div className="hidden rounded-lg bg-stone-200 p-3 lg:block">
            <div className="w-fit shadow">
              <ReceiptView invoice={inv} settings={settings.data} reprint={inv.printCount > 0} />
            </div>
          </div>
        )}
      </div>
      {settings.data && <ReceiptPrintArea invoice={inv} settings={settings.data} reprint={inv.printCount > 0} />}
      {dialog === 'return' && canReturn && <ReturnDialog invoice={inv} preselect={search.get('variant')} onClose={() => setDialog(null)} onDone={refresh} />}
      {dialog === 'cancel' && <CancelDialog invoice={inv} onClose={() => setDialog(null)} onDone={refresh} />}
    </div>
  );
}

/** Every edit of the invoice, newest first: who, when, why, and the invoice before and after. */
function EditHistory({ edits }: { edits: Invoice['edits'] }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  return (
    <Card>
      <CardContent className="grid gap-3 pt-4 text-sm">
        <div>
          <p className="font-semibold">{t('invoices.editsTitle')}</p>
          <p className="text-xs text-stone-500">{t('invoices.originalKept')}</p>
        </div>
        {[...edits].reverse().map((e) => (
          <details key={e.id} className="rounded-lg border border-stone-200 p-3">
            <summary className="cursor-pointer">
              <span className="font-medium">{t('invoices.editBy', { n: e.editNo, name: e.createdByName ?? '—' })}</span>
              <span className="text-stone-500">
                {' '}· {formatDateTime(e.createdAt, locale)}
                {e.reason && ` · ${e.reason}`}
              </span>
            </summary>
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              {([['before', e.before], ['after', e.after]] as const).map(([k, s]) => (
                <div key={k} className="grid content-start gap-1 rounded-md bg-tint/30 p-3">
                  <p className="font-semibold">{t(`invoices.${k}`)}</p>
                  {s.lines.map((l, n) => (
                    <div key={n} className="flex justify-between gap-2">
                      <span>
                        {l.name} × {l.quantity}
                        <span className="text-stone-500">
                          {' '}({formatMoney(l.unitPrice, locale)}
                          {Number(l.discount) > 0 && ` − ${t('invoices.lineDiscount')} ${formatMoney(l.discount, locale)}`})
                        </span>
                      </span>
                      <span className="tabular">{formatMoney(l.net, locale)}</span>
                    </div>
                  ))}
                  <div className="flex justify-between border-t border-stone-200 pt-1 font-semibold">
                    <span>{t('invoices.total')}</span>
                    <span className="tabular">{formatMoney(s.total, locale)}</span>
                  </div>
                  {s.payments.map((p, n) => (
                    <div key={n} className="flex justify-between gap-2 text-stone-600">
                      <span>
                        {p.method} · {p.account}
                        {p.reference && ` · ${p.reference}`}
                      </span>
                      <span className="tabular">{formatMoney(p.amount, locale)}</span>
                    </div>
                  ))}
                  <p className="text-stone-600">
                    {t('invoices.customer')}: {s.customerName ?? t('pos.walkIn')}
                    {s.customerPhone && <span dir="ltr"> 0{s.customerPhone.slice(2)}</span>}
                  </p>
                  <p className="text-stone-600">
                    {t('pos.salesperson')}: {s.salesperson ?? '—'}
                  </p>
                </div>
              ))}
            </div>
          </details>
        ))}
      </CardContent>
    </Card>
  );
}

function useApproval() {
  const [state, setState] = useState<{ permission: OverridePermission; reason: string; retry: (token: string) => void } | null>(null);
  const dialog = state && <ApprovalDialog permission={state.permission} reason={state.reason} onClose={() => setState(null)} onApproved={(tok) => state.retry(tok)} />;
  return { ask: setState, dialog };
}

/** Refund-method choice meaning "give a purchase voucher instead of money". */
export const VOUCHER = '__voucher__';

function ReturnDialog({ invoice, preselect, onClose, onDone }: { invoice: Invoice; /** variant found by its code on the returns page: one piece is filled in */ preselect?: string | null; onClose: () => void; onDone: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const methods = usePaymentMethods();
  const approval = useApproval();
  const key = useMemo(() => newKey(), []);
  const [rows, setRows] = useState(() => {
    const open = invoice.items.filter((i) => i.returnedQty < i.quantity);
    const wanted = open.find((i) => i.variantId === preselect);
    return open.map((i) => ({ item: i, qty: i === wanted ? '1' : '', condition: 'SELLABLE' as 'SELLABLE' | 'DAMAGED' | 'EXPIRED' }));
  });
  const [reason, setReason] = useState('');
  // Default refund method = how the invoice was paid (its largest payment); the cashier can change it.
  const original = [...invoice.payments].sort((a, b) => Number(b.amount) - Number(a.amount))[0]?.method;
  const [refundMethodId, setRefundMethodId] = useState(original && original.kind !== 'CASH' ? original.id : Number(invoice.voucherApplied) > 0 && !invoice.payments.length ? VOUCHER : '');
  const [voucherExpiry, setVoucherExpiry] = useState(defaultVoucherExpiry);
  const asVoucher = refundMethodId === VOUCHER;
  const [exchange, setExchange] = useState(false);
  const [newLines, setNewLines] = useState<{ variantId: string; name: string; price: string; quantity: number }[]>([]);
  const [cashPaid, setCashPaid] = useState('');

  const refund = rows.reduce((a, r) => a + (Number(r.qty) > 0 ? (Number(r.item.netTotal) * Number(r.qty)) / r.item.quantity : 0), 0);
  const newTotal = newLines.reduce((a, l) => a + Number(l.price) * l.quantity, 0);
  const diff = exchange ? newTotal - refund : -refund;
  const cashId = methods.data?.find((m) => m.kind === 'CASH')?.id;

  const save = useMutation({
    mutationFn: (approvalToken: string | null) =>
      api.post<{ number: string; voucherCode: string | null; voucherRefund: string }>(
        '/returns',
        {
          invoiceId: invoice.id,
          lines: rows.filter((r) => Number(r.qty) > 0).map((r) => ({ salesItemId: r.item.id, quantity: Number(r.qty), condition: r.condition })),
          reason,
          refundMethodId: asVoucher ? null : refundMethodId || null,
          refundVoucher: asVoucher && !exchange ? { expiresAt: voucherExpiry } : null,
          exchange: exchange && newLines.length ? { lines: newLines.map((l) => ({ variantId: l.variantId, quantity: l.quantity })), payments: diff > 0 && cashId ? [{ methodId: cashId, amount: cashPaid || diff.toFixed(2) }] : [] } : null,
          approvalToken,
        },
        { 'Idempotency-Key': key },
      ),
    onSuccess: (r) => {
      toast.success(t('returns.done', { number: r.number }));
      if (r.voucherCode) toast.success(t('vouchers.issuedOnReturn', { code: r.voucherCode, amount: formatMoney(r.voucherRefund, locale) }), { duration: 15_000 });
      onDone();
      onClose();
    },
    onError: (e) => {
      if (e instanceof ApiError && (e.code === 'RETURN_APPROVAL_REQUIRED' || e.code === 'RETURN_WINDOW_EXPIRED' || e.code === 'DISCOUNT_APPROVAL_REQUIRED')) {
        approval.ask({ permission: e.code === 'DISCOUNT_APPROVAL_REQUIRED' ? 'sales.discount.override' : 'sales.return.create', reason: e.message, retry: (tok) => save.mutate(tok) });
      } else errorToast(e, t('common.error'));
    },
  });

  const addNew = (p: Picked) =>
    setNewLines((ls) => {
      const f = ls.find((l) => l.variantId === p.variant.id);
      if (f) return ls.map((l) => (l === f ? { ...l, quantity: l.quantity + 1 } : l));
      const vl = variantLabel(p.variant, locale);
      return [...ls, { variantId: p.variant.id, name: `${nameOf(p.product, locale)}${vl ? ` — ${vl}` : ''}`, price: p.variant.salePrice, quantity: 1 }];
    });

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t('returns.title', { number: invoice.number })}</DialogTitle>
          <DialogDescription>{t('returns.hint')}</DialogDescription>
        </DialogHeader>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th>{t('pos.item')}</Th>
              <Th>{t('returns.returnable')}</Th>
              <Th className="w-24">{t('returns.qty')}</Th>
              <Th className="w-40">{t('returns.condition')}</Th>
            </Tr>
          </thead>
          <tbody>
            {rows.map((r, n) => (
              <Tr key={r.item.id}>
                <Td>{r.item.nameSnapshot}</Td>
                <Td className="tabular">{r.item.quantity - r.item.returnedQty}</Td>
                <Td>
                  <Input type="number" min={0} max={r.item.quantity - r.item.returnedQty} dir="ltr" value={r.qty} onChange={(e) => setRows((rs) => rs.map((x, j) => (j === n ? { ...x, qty: e.target.value } : x)))} />
                </Td>
                <Td>
                  <Select value={r.condition} onChange={(e) => setRows((rs) => rs.map((x, j) => (j === n ? { ...x, condition: e.target.value as typeof r.condition } : x)))}>
                    <option value="SELLABLE">{t('returns.SELLABLE')}</option>
                    <option value="DAMAGED">{t('returns.DAMAGED')}</option>
                    <option value="EXPIRED">{t('returns.EXPIRED')}</option>
                  </Select>
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
        <div className={cn('grid gap-3', !exchange && asVoucher ? 'sm:grid-cols-3' : 'sm:grid-cols-2')}>
          <Field label={t('returns.reason')}>
            <Input value={reason} onChange={(e) => setReason(e.target.value)} required />
          </Field>
          {!exchange && (
            <Field label={t('returns.refundMethod')}>
              <Select value={refundMethodId} onChange={(e) => setRefundMethodId(e.target.value)}>
                {methods.data?.map((m) => (
                  <option key={m.id} value={m.kind === 'CASH' ? '' : m.id}>
                    {locale === 'en' ? m.nameEn : m.nameAr}
                  </option>
                ))}
                <option value={VOUCHER}>{t('vouchers.refundAsVoucher')}</option>
              </Select>
            </Field>
          )}
          {!exchange && asVoucher && (
            <Field label={t('vouchers.expiresAt')}>
              <Input type="date" dir="ltr" value={voucherExpiry} min={new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' })} onChange={(e) => setVoucherExpiry(e.target.value)} />
            </Field>
          )}
        </div>
        {Number(invoice.voucherApplied) > 0 && <p className="rounded-lg bg-gold/10 p-2 text-xs text-stone-700">{t('vouchers.paidByVoucherReturnNote', { amount: formatMoney(invoice.voucherApplied, locale) })}</p>}
        <label className="flex items-center gap-2 text-sm font-medium">
          <Checkbox checked={exchange} onChange={(e) => setExchange(e.target.checked)} />
          {t('returns.exchange')} <span className="text-xs font-normal text-stone-500">— {t('returns.exchangeHint')}</span>
        </label>
        {exchange && (
          <div className="grid gap-2 rounded-lg border border-stone-200 p-3">
            <ProductPicker onPick={addNew} placeholder={t('pos.scan')} />
            {newLines.map((l) => (
              <div key={l.variantId} className="flex items-center justify-between gap-2 text-sm">
                <span>{l.name}</span>
                <span className="flex items-center gap-2">
                  <Input type="number" min={1} dir="ltr" className="h-8 w-16" value={l.quantity} onChange={(e) => setNewLines((ls) => ls.map((x) => (x === l ? { ...x, quantity: Math.max(1, Number(e.target.value) || 1) } : x)))} />
                  <span className="tabular">{formatMoney(Number(l.price) * l.quantity, locale)}</span>
                  <Button variant="ghost" size="icon" onClick={() => setNewLines((ls) => ls.filter((x) => x !== l))}>
                    <X />
                  </Button>
                </span>
              </div>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-tint/30 p-3 text-sm">
          <span>
            {t('returns.refund')}: <b className="tabular">{formatMoney(refund, locale)}</b>
          </span>
          {diff > 0 ? (
            <span className="flex items-center gap-2">
              {t('returns.customerPays')}: <b className="tabular text-red-700">{formatMoney(diff, locale)}</b>
              <Input dir="ltr" inputMode="decimal" className="h-8 w-24" placeholder={diff.toFixed(2)} value={cashPaid} onChange={(e) => setCashPaid(e.target.value)} />
            </span>
          ) : (
            <span>
              {asVoucher && !exchange ? t('vouchers.customerGetsVoucher') : t('returns.customerGets')}: <b className="tabular text-sage">{formatMoney(-diff, locale)}</b>
            </span>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button variant="destructive" disabled={save.isPending || reason.trim().length < 3 || !rows.some((r) => Number(r.qty) > 0) || (exchange && !newLines.length)} onClick={() => save.mutate(null)}>
            <Undo2 />
            {t('returns.submit')}
          </Button>
        </DialogFooter>
        {approval.dialog}
      </DialogContent>
    </Dialog>
  );
}

function CancelDialog({ invoice, onClose, onDone }: { invoice: Invoice; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const approval = useApproval();
  const [reason, setReason] = useState('');
  const save = useMutation({
    mutationFn: (approvalToken: string | null) => api.post<{ returnNumber: string | null }>(`/invoices/${invoice.id}/cancel`, { reason, approvalToken }),
    onSuccess: (r) => {
      toast.success(t('invoices.cancelled_ok', { number: r.returnNumber ?? invoice.number }));
      onDone();
      onClose();
    },
    onError: (e) => {
      if (e instanceof ApiError && e.code === 'CANCEL_APPROVAL_REQUIRED') approval.ask({ permission: 'sales.invoice.cancel', reason: e.message, retry: (tok) => save.mutate(tok) });
      else errorToast(e, t('common.error'));
    },
  });
  const { can } = useAuth();
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {t('invoices.cancel')} — {invoice.number}
          </DialogTitle>
          <DialogDescription>{t('invoices.cancelHint')}</DialogDescription>
        </DialogHeader>
        <Field label={t('returns.reason')}>
          <Input autoFocus value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('common.close')}
          </Button>
          <Button variant="destructive" disabled={save.isPending || reason.trim().length < 3} onClick={() => save.mutate(null)}>
            <Ban />
            {t('invoices.cancel')}
            {!can('sales.invoice.cancel') && ' *'}
          </Button>
        </DialogFooter>
        {approval.dialog}
      </DialogContent>
    </Dialog>
  );
}
