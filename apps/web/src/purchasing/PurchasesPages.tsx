import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, Banknote, CheckCircle2, PackageCheck, Pencil, Plus, Printer, Undo2, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import { ProductPicker, type Picked } from '@/catalog/ProductPicker';
import { nameOf, variantLabel, type Page } from '@/catalog/types';
import { PageHeader } from '@/components/Layout';
import { PrintArea, useCompany } from '@/components/PrintArea';
import { Button } from '@/components/ui/button';
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, CardHeader, CardTitle, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { formatDateTime, type Locale } from '@/i18n';
import { formatDate, formatMoney } from '@/lib/format';
import { cn } from '@/lib/utils';
import { PaymentDialog } from './PaymentDialog';
import { PurchasesTable } from './SuppliersPages';
import { statusTone, useSuppliers, type Purchase, type PurchaseItem } from './types';

export function PurchasesPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const suppliers = useSuppliers();
  const filters = Object.fromEntries(['q', 'supplierId', 'status', 'due', 'page'].map((k) => [k, params.get(k) ?? '']));
  const set = (k: string, v: string) => {
    const n = new URLSearchParams(params);
    if (v) n.set(k, v);
    else n.delete(k);
    if (k !== 'page') n.delete('page');
    setParams(n, { replace: true });
  };
  const qs = new URLSearchParams(Object.entries(filters).filter(([, v]) => v) as [string, string][]);
  const list = useQuery({
    queryKey: ['purchases', qs.toString()],
    queryFn: ({ signal }) => api.get<Page<Purchase>>(`/purchases?${qs}`, signal),
    placeholderData: keepPreviousData,
  });
  const page = Number(filters.page || 1);
  const pages = Math.max(1, Math.ceil((list.data?.total ?? 0) / 25));

  return (
    <div className="mx-auto max-w-7xl">
      <PageHeader
        title={t('purchases.title')}
        subtitle={t('purchases.subtitle')}
        actions={
          <Button onClick={() => navigate('/purchases/new')}>
            <Plus />
            {t('purchases.new')}
          </Button>
        }
      />
      <Card>
        <div className="grid gap-2 border-b border-stone-200 p-3 md:grid-cols-4">
          <Input placeholder={`${t('purchases.number')} / ${t('purchases.supplierInvoiceNo')}`} defaultValue={filters.q} onBlur={(e) => set('q', e.target.value.trim())} />
          <Select value={filters.supplierId} onChange={(e) => set('supplierId', e.target.value)}>
            <option value="">{t('purchases.allSuppliers')}</option>
            {suppliers.data?.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
          <Select value={filters.status} onChange={(e) => set('status', e.target.value)}>
            <option value="">{t('purchases.allStatuses')}</option>
            {(['DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CANCELLED'] as const).map((s) => (
              <option key={s} value={s}>
                {t(`purchases.${s}`)}
              </option>
            ))}
          </Select>
          <Select value={filters.due} onChange={(e) => set('due', e.target.value)}>
            <option value="">—</option>
            <option value="UNPAID">{t('purchases.unpaidOnly')}</option>
            <option value="OVERDUE">{t('purchases.overdueOnly')}</option>
          </Select>
        </div>
        <PurchasesTable rows={list.data?.items ?? []} />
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
      {list.isPending && <p className="p-6 text-center text-sm text-stone-500">{locale && t('common.loading')}</p>}
    </div>
  );
}

interface Line {
  key: string;
  variantId: string;
  label: string;
  code: number;
  tracksExpiry: boolean;
  quantity: string;
  unitCost: string;
  discount: string;
  batchNumber: string;
  expiryDate: string;
}

const money2 = (n: number) => (Math.round(n * 100) / 100).toFixed(2);

export function PurchaseFormPage() {
  const { id } = useParams();
  const editing = !!id;
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [params] = useSearchParams();
  const suppliers = useSuppliers();
  const existing = useQuery({ queryKey: ['purchase', id], queryFn: ({ signal }) => api.get<Purchase>(`/purchases/${id}`, signal), enabled: editing });
  const [f, setF] = useState({
    supplierId: params.get('supplierId') ?? '',
    supplierInvoiceNo: '',
    purchaseDate: new Date().toISOString().slice(0, 10),
    dueDate: '',
    invoiceDiscount: '0',
    extraCosts: '0',
    notes: '',
  });
  const [lines, setLines] = useState<Line[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});

  useEffect(() => {
    const p = existing.data;
    if (!p) return;
    const lineDiscounts = (p.items ?? []).reduce((a, i) => a + Number(i.discount), 0);
    setF({
      supplierId: p.supplierId,
      supplierInvoiceNo: p.supplierInvoiceNo ?? '',
      purchaseDate: p.purchaseDate.slice(0, 10),
      dueDate: p.dueDate?.slice(0, 10) ?? '',
      invoiceDiscount: money2(Number(p.discountTotal) - lineDiscounts),
      extraCosts: p.extraCosts,
      notes: p.notes ?? '',
    });
    setLines(
      (p.items ?? []).map((i) => ({
        key: i.id,
        variantId: i.variantId,
        label: `${nameOf(i.variant.product, locale)}${i.variant.isDefault ? '' : ` — ${i.variant.nameAr ?? ''}`}`,
        code: i.variant.product.code,
        tracksExpiry: i.variant.product.tracksExpiry,
        quantity: String(i.quantity),
        unitCost: Number(i.unitCost).toString(),
        discount: Number(i.discount).toString(),
        batchNumber: i.batchNumber ?? '',
        expiryDate: i.expiryDate?.slice(0, 10) ?? '',
      })),
    );
  }, [existing.data, locale]);

  const add = (p: Picked) =>
    setLines((ls) => {
      const found = ls.find((l) => l.variantId === p.variant.id);
      if (found) return ls.map((l) => (l === found ? { ...l, quantity: String(Number(l.quantity || 0) + 1) } : l));
      return [
        ...ls,
        {
          key: crypto.randomUUID(),
          variantId: p.variant.id,
          label: `${nameOf(p.product, locale)}${p.variant.isDefault ? '' : ` — ${variantLabel(p.variant, locale)}`}`,
          code: p.product.code,
          tracksExpiry: p.product.tracksExpiry,
          quantity: '1',
          unitCost: p.variant.avgCost ? Number(p.variant.avgCost).toFixed(2) : '',
          discount: '0',
          batchNumber: '',
          expiryDate: '',
        },
      ];
    });
  const upd = (l: Line, patch: Partial<Line>) => setLines((ls) => ls.map((x) => (x === l ? { ...x, ...patch } : x)));

  // Display totals (the server recomputes everything with exact decimal maths).
  const totals = useMemo(() => {
    const sub = lines.reduce((a, l) => a + Number(l.quantity || 0) * Number(l.unitCost || 0), 0);
    const disc = lines.reduce((a, l) => a + Number(l.discount || 0), 0) + Number(f.invoiceDiscount || 0);
    return { sub, disc, grand: sub - disc + Number(f.extraCosts || 0) };
  }, [lines, f.invoiceDiscount, f.extraCosts]);

  const save = useMutation({
    mutationFn: () => {
      const body = {
        supplierId: f.supplierId,
        supplierInvoiceNo: f.supplierInvoiceNo || null,
        purchaseDate: f.purchaseDate,
        dueDate: f.dueDate || null,
        invoiceDiscount: f.invoiceDiscount || '0',
        extraCosts: f.extraCosts || '0',
        notes: f.notes || null,
        items: lines.map((l) => ({
          variantId: l.variantId,
          quantity: Number(l.quantity),
          unitCost: l.unitCost || '0',
          discount: l.discount || '0',
          batchNumber: l.batchNumber || null,
          expiryDate: l.expiryDate || null,
        })),
      };
      return editing ? api.patch<Purchase>(`/purchases/${id}`, { ...body, version: existing.data!.version }) : api.post<Purchase>('/purchases', body);
    },
    onSuccess: (p) => {
      toast.success(t('common.saved'));
      void qc.invalidateQueries({ queryKey: ['purchases'] });
      qc.setQueryData(['purchase', p.id], p);
      navigate(`/purchases/${p.id}`);
    },
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });

  return (
    <form
      className="mx-auto grid max-w-7xl gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        setErrors({});
        save.mutate();
      }}
    >
      <PageHeader
        title={editing ? `${t('purchases.edit')} — ${existing.data?.number ?? ''}` : t('purchases.new')}
        actions={
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={() => navigate(-1)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={save.isPending || !f.supplierId || lines.length === 0}>
              {t('purchases.saveDraft')}
            </Button>
          </div>
        }
      />
      <Card>
        <CardContent className="grid gap-3 pt-5 md:grid-cols-4">
          <Field label={t('purchases.supplier')} error={errors.supplierId}>
            <Select value={f.supplierId} onChange={(e) => setF({ ...f, supplierId: e.target.value })} required>
              <option value="">{t('purchases.selectSupplier')}</option>
              {suppliers.data
                ?.filter((s) => s.status === 'ACTIVE' || s.id === f.supplierId)
                .map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.code} — {s.name}
                  </option>
                ))}
            </Select>
          </Field>
          <Field label={t('purchases.supplierInvoiceNo')}>
            <Input dir="ltr" value={f.supplierInvoiceNo} onChange={(e) => setF({ ...f, supplierInvoiceNo: e.target.value })} />
          </Field>
          <Field label={t('purchases.date')}>
            <Input type="date" dir="ltr" value={f.purchaseDate} onChange={(e) => setF({ ...f, purchaseDate: e.target.value })} required />
          </Field>
          <Field label={t('purchases.dueDate')} hint={t('purchases.dueHint')}>
            <Input type="date" dir="ltr" value={f.dueDate} onChange={(e) => setF({ ...f, dueDate: e.target.value })} />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base text-gold">{t('purchases.items')}</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-3">
          <ProductPicker onPick={add} placeholder={t('purchases.addItem')} autoFocus={!editing} />
          {errors.items && <p className="text-xs text-red-700">{errors.items}</p>}
          {lines.length > 0 && (
            <Table>
              <thead>
                <Tr className="hover:bg-transparent">
                  <Th>{t('catalog.name')}</Th>
                  <Th className="w-24">{t('purchases.qty')}</Th>
                  <Th className="w-28">{t('purchases.unitCost')}</Th>
                  <Th className="w-28">{t('purchases.lineDiscount')}</Th>
                  <Th className="w-32">{t('purchases.batch')}</Th>
                  <Th className="w-40">{t('purchases.expiry')}</Th>
                  <Th>{t('purchases.lineTotal')}</Th>
                  <Th />
                </Tr>
              </thead>
              <tbody>
                {lines.map((l) => (
                  <Tr key={l.key}>
                    <Td>
                      <span className="me-1 text-xs text-stone-500 tabular">{l.code}</span>
                      {l.label}
                    </Td>
                    <Td>
                      <Input type="number" min={1} dir="ltr" value={l.quantity} onChange={(e) => upd(l, { quantity: e.target.value })} />
                    </Td>
                    <Td>
                      <Input dir="ltr" inputMode="decimal" value={l.unitCost} onChange={(e) => upd(l, { unitCost: e.target.value })} />
                    </Td>
                    <Td>
                      <Input dir="ltr" inputMode="decimal" value={l.discount} onChange={(e) => upd(l, { discount: e.target.value })} />
                    </Td>
                    <Td>
                      <Input dir="ltr" value={l.batchNumber} placeholder={l.tracksExpiry ? '*' : ''} onChange={(e) => upd(l, { batchNumber: e.target.value })} />
                    </Td>
                    <Td>
                      <Input type="date" dir="ltr" value={l.expiryDate} onChange={(e) => upd(l, { expiryDate: e.target.value })} />
                    </Td>
                    <Td className="whitespace-nowrap tabular">{formatMoney(Number(l.quantity || 0) * Number(l.unitCost || 0) - Number(l.discount || 0), locale)}</Td>
                    <Td>
                      <Button type="button" variant="ghost" size="icon" onClick={() => setLines((ls) => ls.filter((x) => x !== l))}>
                        <X />
                      </Button>
                    </Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          )}
          {lines.some((l) => l.tracksExpiry) && <p className="text-xs text-stone-500">* {t('purchases.batchRequired')}</p>}
        </CardContent>
      </Card>

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardContent className="grid gap-3 pt-5 sm:grid-cols-2">
            <Field label={t('purchases.invoiceDiscount')} error={errors.invoiceDiscount}>
              <Input dir="ltr" inputMode="decimal" value={f.invoiceDiscount} onChange={(e) => setF({ ...f, invoiceDiscount: e.target.value })} />
            </Field>
            <Field label={t('purchases.extraCosts')} hint={t('purchases.extraHint')}>
              <Input dir="ltr" inputMode="decimal" value={f.extraCosts} onChange={(e) => setF({ ...f, extraCosts: e.target.value })} />
            </Field>
            <div className="sm:col-span-2">
              <Field label={t('suppliers.notes')}>
                <Input value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />
              </Field>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="grid gap-2 pt-5 text-sm">
            {[
              [t('purchases.subtotal'), totals.sub],
              [t('purchases.invoiceDiscount'), -totals.disc],
              [t('purchases.extraCosts'), Number(f.extraCosts || 0)],
            ].map(([k, v]) => (
              <div key={k as string} className="flex justify-between">
                <span className="text-stone-500">{k}</span>
                <span className="tabular">{formatMoney(v as number, locale)}</span>
              </div>
            ))}
            <div className="flex justify-between border-t border-stone-200 pt-2 text-lg font-semibold">
              <span>{t('purchases.grandTotal')}</span>
              <span className="tabular">{formatMoney(totals.grand, locale)}</span>
            </div>
          </CardContent>
        </Card>
      </div>
    </form>
  );
}

export function PurchaseDetailPage() {
  const { id } = useParams();
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { can } = useAuth();
  const [dialog, setDialog] = useState<'receive' | 'pay' | 'return' | 'cancel' | null>(null);
  const [tab, setTab] = useState<'items' | 'receipts' | 'returns' | 'payments'>('items');
  const q = useQuery({ queryKey: ['purchase', id], queryFn: ({ signal }) => api.get<Purchase>(`/purchases/${id}`, signal) });
  const refresh = (p?: Purchase) => {
    if (p) qc.setQueryData(['purchase', id], p);
    else void qc.invalidateQueries({ queryKey: ['purchase', id] });
    for (const k of ['purchases', 'products', 'product', 'inventory', 'supplier', 'suppliers']) void qc.invalidateQueries({ queryKey: [k] });
  };
  const action = useMutation({
    mutationFn: (a: 'confirm' | 'cancel') => api.post<Purchase>(`/purchases/${id}/${a}`, {}),
    onSuccess: (p) => {
      toast.success(t('common.saved'));
      setDialog(null);
      refresh(p);
    },
    onError: (e) => errorToast(e, t('common.error')),
  });

  if (!q.data) return <p className="p-6 text-sm text-stone-500">{t('common.loading')}</p>;
  const p = q.data;
  const canReceive = ['DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED'].includes(p.status) && can('inventory.view');
  const canReturn = (p.items ?? []).some((i) => i.receivedQty > i.returnedQty);
  const canPay = p.status !== 'CANCELLED' && Number(p.remaining) > 0;

  return (
    <div className="mx-auto grid max-w-7xl gap-4">
      <PurchasePrint p={p} />
      <PageHeader
        title={`${t('purchases.number')} ${p.number}`}
        subtitle={`${p.supplier.name}${p.supplierInvoiceNo ? ` · ${t('purchases.supplierInvoiceNo')}: ${p.supplierInvoiceNo}` : ''}`}
        actions={
          <div className="flex flex-wrap gap-2">
            <Badge tone={statusTone[p.status]} className="self-center text-sm">
              {t(`purchases.${p.status}`)}
            </Badge>
            {p.status === 'DRAFT' && (
              <>
                <Button variant="outline" onClick={() => navigate(`/purchases/${p.id}/edit`)}>
                  <Pencil />
                  {t('common.edit')}
                </Button>
                <Button variant="outline" title={t('purchases.confirmHint')} onClick={() => action.mutate('confirm')}>
                  <CheckCircle2 />
                  {t('purchases.confirm')}
                </Button>
              </>
            )}
            {canReceive && (
              <Button onClick={() => setDialog('receive')}>
                <PackageCheck />
                {t('purchases.receive')}
              </Button>
            )}
            {canPay && (
              <Button variant="secondary" onClick={() => setDialog('pay')}>
                <Banknote />
                {t('purchases.pay')}
              </Button>
            )}
            {canReturn && (
              <Button variant="outline" onClick={() => setDialog('return')}>
                <Undo2 />
                {t('purchases.return')}
              </Button>
            )}
            <Button variant="outline" onClick={() => window.print()}>
              <Printer />
              {t('purchases.print')}
            </Button>
            {['DRAFT', 'ORDERED'].includes(p.status) && Number(p.receivedTotal) === 0 && Number(p.paidTotal) === 0 && (
              <Button variant="ghost" className="text-red-700" onClick={() => setDialog('cancel')}>
                <Ban />
                {t('purchases.cancel')}
              </Button>
            )}
          </div>
        }
      />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
        {[
          [t('purchases.grandTotal'), p.grandTotal, ''],
          [t('purchases.receivedTotal'), p.receivedTotal, ''],
          [t('purchases.returnedTotal'), p.returnedTotal, ''],
          [t('purchases.paidTotal'), p.paidTotal, ''],
          [t('purchases.payableNow'), p.payableNow, Number(p.payableNow) > 0 ? 'text-red-700' : ''],
          [t('purchases.remaining'), p.remaining, Number(p.remaining) > 0 ? 'text-red-700' : 'text-sage'],
        ].map(([k, v, cls]) => (
          <Card key={k}>
            <CardContent className="pt-4">
              <p className="text-xs text-stone-500">{k}</p>
              <p className={cn('mt-1 font-semibold tabular', cls)}>{formatMoney(v, locale)}</p>
            </CardContent>
          </Card>
        ))}
      </div>
      <p className="text-sm text-stone-500">
        {t('purchases.date')}: {formatDate(p.purchaseDate, locale)}
        {p.dueDate && ` · ${t('purchases.dueDate')}: ${formatDate(p.dueDate, locale)}`}
        {' · '}
        <Link className="hover:underline" to={`/suppliers/${p.supplier.id}`}>
          {t('suppliers.statement')}
        </Link>
        {p.notes && ` · ${p.notes}`}
      </p>

      <div className="flex gap-1 overflow-x-auto border-b border-stone-200">
        {(['items', 'receipts', 'returns', 'payments'] as const).map((k) => (
          <button
            key={k}
            onClick={() => setTab(k)}
            className={cn('-mb-px shrink-0 whitespace-nowrap border-b-2 px-4 py-2 text-sm', tab === k ? 'border-gold font-semibold' : 'border-transparent text-stone-500 hover:text-ink')}
          >
            {t(k === 'items' ? 'purchases.items' : k === 'receipts' ? 'purchases.receipts' : k === 'returns' ? 'purchases.returns' : 'suppliers.payments')}
          </button>
        ))}
      </div>

      {tab === 'items' && (
        <Card>
          <Table>
            <thead>
              <Tr className="hover:bg-transparent">
                <Th>#</Th>
                <Th>{t('catalog.name')}</Th>
                <Th>{t('purchases.qty')}</Th>
                <Th>{t('purchases.unitCost')}</Th>
                <Th>{t('purchases.lineDiscount')}</Th>
                <Th>{t('purchases.landedUnit')}</Th>
                <Th>{t('purchases.received')}</Th>
                <Th>{t('purchases.returned')}</Th>
                <Th>{t('purchases.batch')}</Th>
              </Tr>
            </thead>
            <tbody>
              {p.items?.map((i) => (
                <Tr key={i.id}>
                  <Td className="tabular">{i.lineNo}</Td>
                  <Td>
                    <Link to={`/products/${i.variant.product.id}`} className="hover:underline">
                      <span className="me-1 text-xs text-stone-500 tabular">{i.variant.product.code}</span>
                      {nameOf(i.variant.product, locale)}
                    </Link>
                    {!i.variant.isDefault && <span className="text-stone-500"> — {i.variant.nameAr}</span>}
                  </Td>
                  <Td className="tabular">{i.quantity}</Td>
                  <Td className="tabular">{formatMoney(i.unitCost, locale)}</Td>
                  <Td className="tabular">{formatMoney(i.discount, locale)}</Td>
                  <Td className="tabular">{i.landedUnitCost ? formatMoney(i.landedUnitCost, locale) : '—'}</Td>
                  <Td className={cn('tabular', i.receivedQty === i.quantity ? 'text-sage' : i.receivedQty > 0 ? 'text-gold' : '')}>
                    {i.receivedQty} / {i.quantity}
                  </Td>
                  <Td className="tabular">{i.returnedQty || '—'}</Td>
                  <Td dir="ltr" className="text-start text-xs">
                    {i.batchNumber ?? '—'}
                    {i.expiryDate && ` · ${formatDate(i.expiryDate, locale)}`}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
      {tab === 'receipts' && (
        <Card>
          <Table>
            <thead>
              <Tr className="hover:bg-transparent">
                <Th>{t('catalog.date')}</Th>
                <Th>{t('stocktake.lines')}</Th>
                <Th>{t('inventory.value')}</Th>
              </Tr>
            </thead>
            <tbody>
              {p.receipts?.map((r) => (
                <Tr key={r.id}>
                  <Td className="whitespace-nowrap tabular">{formatDateTime(r.receivedAt, locale)}</Td>
                  <Td className="tabular">{r.lines.reduce((a, l) => a + l.quantity, 0)}</Td>
                  <Td className="font-semibold tabular">{formatMoney(r.totalValue, locale)}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
          {p.receipts?.length === 0 && <p className="p-6 text-center text-sm text-stone-500">{t('common.none')}</p>}
        </Card>
      )}
      {tab === 'returns' && (
        <Card>
          <Table>
            <thead>
              <Tr className="hover:bg-transparent">
                <Th>{t('inventory.number')}</Th>
                <Th>{t('catalog.date')}</Th>
                <Th>{t('inventory.value')}</Th>
                <Th>{t('purchases.reason')}</Th>
              </Tr>
            </thead>
            <tbody>
              {p.returns?.map((r) => (
                <Tr key={r.id}>
                  <Td dir="ltr" className="text-start tabular">{r.number}</Td>
                  <Td className="whitespace-nowrap tabular">{formatDateTime(r.createdAt, locale)}</Td>
                  <Td className="font-semibold tabular">{formatMoney(r.total, locale)}</Td>
                  <Td>{r.reason ?? '—'}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
          {p.returns?.length === 0 && <p className="p-6 text-center text-sm text-stone-500">{t('common.none')}</p>}
        </Card>
      )}
      {tab === 'payments' && (
        <Card>
          <Table>
            <thead>
              <Tr className="hover:bg-transparent">
                <Th>{t('inventory.number')}</Th>
                <Th>{t('catalog.date')}</Th>
                <Th>{t('purchases.amount')}</Th>
                <Th>{t('purchases.account')}</Th>
                <Th>{t('purchases.reference')}</Th>
              </Tr>
            </thead>
            <tbody>
              {p.payments?.map((r) => (
                <Tr key={r.id}>
                  <Td dir="ltr" className="text-start tabular">{r.number}</Td>
                  <Td className="whitespace-nowrap tabular">{formatDateTime(r.paidAt, locale)}</Td>
                  <Td className="font-semibold tabular">{formatMoney(r.amount, locale)}</Td>
                  <Td>{r.account.name}</Td>
                  <Td>{r.reference ?? '—'}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
          {p.payments?.length === 0 && <p className="p-6 text-center text-sm text-stone-500">{t('common.none')}</p>}
        </Card>
      )}

      {dialog === 'receive' && <ReceiveDialog purchase={p} onClose={() => setDialog(null)} onDone={refresh} />}
      {dialog === 'return' && <ReturnDialog purchase={p} onClose={() => setDialog(null)} onDone={() => refresh()} />}
      {dialog === 'pay' && (
        <PaymentDialog
          title={t('purchases.payTitle', { name: `${p.supplier.name} — ${p.number}` })}
          path={`/purchases/${p.id}/payments`}
          suggested={Number(p.payableNow) > 0 ? p.payableNow : p.remaining}
          onClose={() => setDialog(null)}
        />
      )}
      <ConfirmDialog
        open={dialog === 'cancel'}
        onOpenChange={(o) => !o && setDialog(null)}
        title={t('purchases.cancel')}
        description={t('purchases.cancelConfirm', { number: p.number })}
        confirmLabel={t('purchases.cancel')}
        cancelLabel={t('common.close')}
        destructive
        pending={action.isPending}
        onConfirm={() => action.mutate('cancel')}
      />
    </div>
  );
}

function ReceiveDialog({ purchase, onClose, onDone }: { purchase: Purchase; onClose: () => void; onDone: (p: Purchase) => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const open = (purchase.items ?? []).filter((i) => i.receivedQty < i.quantity);
  const [rows, setRows] = useState(
    open.map((i) => ({ item: i, quantity: String(i.quantity - i.receivedQty), batchNumber: i.batchNumber ?? '', expiryDate: i.expiryDate?.slice(0, 10) ?? '' })),
  );
  const receive = useMutation({
    mutationFn: () =>
      api.post<Purchase>(`/purchases/${purchase.id}/receive`, {
        lines: rows
          .filter((r) => Number(r.quantity) > 0)
          .map((r) => ({ itemId: r.item.id, quantity: Number(r.quantity), batchNumber: r.batchNumber || null, expiryDate: r.expiryDate || null })),
      }),
    onSuccess: (p) => {
      toast.success(t('purchases.received_ok'));
      onDone(p);
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  const label = (i: PurchaseItem) => `${nameOf(i.variant.product, locale)}${i.variant.isDefault ? '' : ` — ${i.variant.nameAr ?? ''}`}`;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>{t('purchases.receiveTitle', { number: purchase.number })}</DialogTitle>
          <DialogDescription>{t('purchases.confirmHint')}</DialogDescription>
        </DialogHeader>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th>{t('catalog.name')}</Th>
              <Th>{t('purchases.remainingQty')}</Th>
              <Th className="w-28">{t('purchases.receiveNow')}</Th>
              <Th className="w-32">{t('purchases.batch')}</Th>
              <Th className="w-40">{t('purchases.expiry')}</Th>
            </Tr>
          </thead>
          <tbody>
            {rows.map((r, n) => {
              const setRow = (patch: Partial<typeof r>) => setRows((rs) => rs.map((x, j) => (j === n ? { ...x, ...patch } : x)));
              return (
                <Tr key={r.item.id}>
                  <Td>{label(r.item)}</Td>
                  <Td className="tabular">{r.item.quantity - r.item.receivedQty}</Td>
                  <Td>
                    <Input type="number" min={0} max={r.item.quantity - r.item.receivedQty} dir="ltr" value={r.quantity} onChange={(e) => setRow({ quantity: e.target.value })} />
                  </Td>
                  <Td>
                    <Input dir="ltr" value={r.batchNumber} required={r.item.variant.product.tracksExpiry && Number(r.quantity) > 0} onChange={(e) => setRow({ batchNumber: e.target.value })} />
                  </Td>
                  <Td>
                    <Input type="date" dir="ltr" value={r.expiryDate} required={r.item.variant.product.tracksExpiry && Number(r.quantity) > 0} onChange={(e) => setRow({ expiryDate: e.target.value })} />
                  </Td>
                </Tr>
              );
            })}
          </tbody>
        </Table>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button disabled={receive.isPending || !rows.some((r) => Number(r.quantity) > 0)} onClick={() => receive.mutate()}>
            <PackageCheck />
            {t('purchases.receive')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ReturnDialog({ purchase, onClose, onDone }: { purchase: Purchase; onClose: () => void; onDone: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const items = (purchase.items ?? []).filter((i) => i.receivedQty > i.returnedQty);
  const [qty, setQty] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const save = useMutation({
    mutationFn: () =>
      api.post<{ number: string }>(`/purchases/${purchase.id}/returns`, {
        reason,
        lines: Object.entries(qty)
          .filter(([, v]) => Number(v) > 0)
          .map(([itemId, v]) => ({ itemId, quantity: Number(v) })),
      }),
    onSuccess: (r) => {
      toast.success(t('purchases.returned_ok', { number: r.number }));
      onDone();
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t('purchases.returnTitle', { number: purchase.number })}</DialogTitle>
        </DialogHeader>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th>{t('catalog.name')}</Th>
              <Th>{t('purchases.returnable')}</Th>
              <Th className="w-28">{t('purchases.returnQty')}</Th>
            </Tr>
          </thead>
          <tbody>
            {items.map((i) => (
              <Tr key={i.id}>
                <Td>
                  {nameOf(i.variant.product, locale)}
                  {!i.variant.isDefault && <span className="text-stone-500"> — {i.variant.nameAr}</span>}
                </Td>
                <Td className="tabular">{i.receivedQty - i.returnedQty}</Td>
                <Td>
                  <Input type="number" min={0} max={i.receivedQty - i.returnedQty} dir="ltr" value={qty[i.id] ?? ''} onChange={(e) => setQty({ ...qty, [i.id]: e.target.value })} />
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
        <Field label={t('purchases.reason')}>
          <Input value={reason} onChange={(e) => setReason(e.target.value)} required />
        </Field>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button variant="destructive" disabled={save.isPending || reason.trim().length < 3 || !Object.values(qty).some((v) => Number(v) > 0)} onClick={() => save.mutate()}>
            <Undo2 />
            {t('purchases.return')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A4 copy of a purchase invoice: for the supplier file and the goods receiver's signature. */
function PurchasePrint({ p }: { p: Purchase }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const company = useCompany().data;
  const money = (v: string) => formatMoney(v, locale);
  return (
    <PrintArea size="A4" margin="12mm">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', borderBottom: '2px solid #000', paddingBottom: 6, marginBottom: 8 }}>
        <div>
          <div style={{ fontSize: 16, fontWeight: 700 }}>{company?.nameAr ?? ''}</div>
          <div>{[company?.address, company?.phone].filter(Boolean).join(' · ')}</div>
          {company?.taxNumber ? <div>{company.taxNumber}</div> : null}
        </div>
        <div style={{ textAlign: 'end' }}>
          <div style={{ fontSize: 16, fontWeight: 700 }}>{t('purchases.printTitle')}</div>
          <div dir="ltr">{p.number}</div>
          <div>{t(`purchases.${p.status}`)}</div>
        </div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4, marginBottom: 8 }}>
        <div>
          <b>{t('purchases.supplier')}:</b> {p.supplier.name}
        </div>
        <div>
          <b>{t('purchases.supplierInvoiceNo')}:</b> {p.supplierInvoiceNo ?? '—'}
        </div>
        <div>
          <b>{t('purchases.date')}:</b> {formatDate(p.purchaseDate, locale)}
        </div>
        <div>
          <b>{t('purchases.dueDate')}:</b> {p.dueDate ? formatDate(p.dueDate, locale) : '—'}
        </div>
      </div>
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>{t('purchases.items')}</th>
            <th className="num">{t('purchases.qty')}</th>
            <th className="num">{t('purchases.received')}</th>
            <th className="num">{t('purchases.unitCostShort')}</th>
            <th className="num">{t('purchases.lineDiscount')}</th>
            <th className="num">{t('purchases.lineTotal')}</th>
          </tr>
        </thead>
        <tbody>
          {(p.items ?? []).map((i) => {
            const gross = Number(i.unitCost) * i.quantity - Number(i.discount);
            return (
              <tr key={i.id}>
                <td>{i.lineNo}</td>
                <td>
                  {i.variant.product.code} — {nameOf(i.variant.product, locale)}
                  {i.variant.isDefault ? '' : ` — ${i.variant.nameAr ?? ''}`}
                  {i.batchNumber ? ` · ${i.batchNumber}` : ''}
                  {i.expiryDate ? ` · ${formatDate(i.expiryDate, locale)}` : ''}
                </td>
                <td className="num">{i.quantity}</td>
                <td className="num">{i.receivedQty}</td>
                <td className="num">{money(i.unitCost)}</td>
                <td className="num">{Number(i.discount) ? money(i.discount) : '—'}</td>
                <td className="num">{money(gross.toFixed(2))}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div style={{ marginTop: 8, marginInlineStart: 'auto', width: '45%' }}>
        {(
          [
            [t('purchases.subtotal'), p.subtotal],
            [t('purchases.discountsTotal'), p.discountTotal],
            [t('purchases.extraCosts'), p.extraCosts],
            [t('purchases.grandTotal'), p.grandTotal],
            [t('purchases.receivedTotal'), p.receivedTotal],
            [t('purchases.paidTotal'), p.paidTotal],
            [t('purchases.remaining'), p.remaining],
          ] as const
        ).map(([k, v], n) => (
          <div key={k} style={{ display: 'flex', justifyContent: 'space-between', fontWeight: n === 3 || n === 6 ? 700 : 400, borderTop: n === 3 ? '1px solid #000' : undefined }}>
            <span>{k}</span>
            <span className="num">{money(v)}</span>
          </div>
        ))}
      </div>
      {p.notes ? <p style={{ marginTop: 8 }}>{p.notes}</p> : null}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 40, marginTop: 40 }}>
        <div style={{ borderTop: '1px solid #000', paddingTop: 2 }}>{t('purchases.signReceiver')}</div>
        <div style={{ borderTop: '1px solid #000', paddingTop: 2 }}>{t('purchases.signAccountant')}</div>
      </div>
      <div style={{ marginTop: 12, fontSize: 9, color: '#555' }}>
        {t('purchases.printedAt')} {formatDateTime(new Date().toISOString(), locale)}
      </div>
    </PrintArea>
  );
}
