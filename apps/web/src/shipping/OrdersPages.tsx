import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import JsBarcode from 'jsbarcode';
import { Ban, CheckCircle2, Package, Pencil, Plus, Printer, RotateCcw, Trash2, Truck, Wallet, XCircle, Undo2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import { ProductPicker, type Picked } from '@/catalog/ProductPicker';
import { nameOf, variantLabel, type Page } from '@/catalog/types';
import { displayPhone, type Customer } from '@/customers/CustomersPages';
import { PageHeader } from '@/components/Layout';
import { PrintArea, useCompany } from '@/components/PrintArea';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, CardHeader, CardTitle, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { LinkRow, ListState, Stepper } from '@/components/ui/states';
import { formatDateTime, type Locale } from '@/i18n';
import { EGYPT_GOVERNORATES } from '@/i18n.shipping';
import { formatDate, formatMoney } from '@/lib/format';
import { cn } from '@/lib/utils';
import { collectionTone, orderStatusTone, useCarriers, useZones, type OrderDetail, type OrderRow, type OrderStatus } from './types';

const STATUSES: OrderStatus[] = ['NEW', 'CONFIRMED', 'PREPARING', 'READY_TO_SHIP', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'REJECTED', 'RETURNED_PARTIAL', 'RETURNED_FULL', 'CANCELLED'];

// ───────────────────────── list ─────────────────────────

export function OrdersPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const navigate = useNavigate();
  const [f, setF] = useState({ status: '', collectionStatus: '', q: '', from: '', to: '' });
  const params = new URLSearchParams(Object.entries({ ...f, pageSize: '100' }).filter(([, v]) => v) as [string, string][]);
  const list = useQuery({ queryKey: ['orders', f], queryFn: ({ signal }) => api.get<Page<OrderRow> & { counts: Record<string, number> }>(`/orders?${params}`, signal) });
  const counts = list.data?.counts ?? {};
  const all = Object.values(counts).reduce((a, b) => a + b, 0);
  return (
    <div className="mx-auto grid max-w-7xl gap-4">
      <PageHeader
        title={t('orders.title')}
        subtitle={t('orders.subtitle')}
        actions={
          <Button onClick={() => navigate('/orders/new')}>
            <Plus />
            {t('orders.new')}
          </Button>
        }
      />
      <div className="flex flex-wrap gap-1.5">
        {[['', all] as const, ...STATUSES.filter((s) => counts[s]).map((s) => [s, counts[s]!] as const)].map(([s, n]) => (
          <button
            key={s || 'all'}
            onClick={() => setF({ ...f, status: s })}
            className={cn('rounded-full border px-3 py-1 text-sm', f.status === s ? 'border-gold bg-gold text-white' : 'border-stone-200 hover:border-gold')}
          >
            {s ? t(`orders.STATUS.${s}` as never) : t('orders.all')} <span className="tabular opacity-70">{n}</span>
          </button>
        ))}
      </div>
      <Card>
        <div className="flex flex-wrap gap-3 border-b border-stone-200 p-3">
          <Input className="w-72" placeholder={t('orders.search')} value={f.q} onChange={(e) => setF({ ...f, q: e.target.value })} />
          <Select className="w-48" value={f.collectionStatus} onChange={(e) => setF({ ...f, collectionStatus: e.target.value })}>
            <option value="">{t('orders.collection')}</option>
            {Object.keys(collectionTone).map((c) => (
              <option key={c} value={c}>
                {t(`orders.COLLECTION.${c}` as never)}
              </option>
            ))}
          </Select>
          <Input type="date" dir="ltr" className="w-40" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} />
          <Input type="date" dir="ltr" className="w-40" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} />
        </div>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th>{t('orders.number')}</Th>
              <Th>{t('orders.date')}</Th>
              <Th>{t('orders.customer')}</Th>
              <Th>{t('orders.governorate')}</Th>
              <Th>{t('orders.source')}</Th>
              <Th>{t('orders.status')}</Th>
              <Th>{t('orders.collection')}</Th>
              <Th>{t('orders.carrier')}</Th>
              <Th>{t('orders.total')}</Th>
            </Tr>
          </thead>
          <tbody>
            {list.data?.items.map((o) => (
              <LinkRow key={o.id} label={o.number} onOpen={() => navigate(`/orders/${o.id}`)}>
                <Td dir="ltr" className="whitespace-nowrap text-start font-medium tabular">{o.number}</Td>
                <Td className="whitespace-nowrap tabular">{formatDateTime(o.createdAt, locale)}</Td>
                <Td>
                  <div>{o.customerName}</div>
                  <div dir="ltr" className="text-end text-xs text-stone-500 tabular">
                    {displayPhone(o.phone)}
                  </div>
                </Td>
                <Td>{o.governorate}</Td>
                <Td className="text-xs">{t(`orders.SOURCE.${o.source}` as never)}</Td>
                <Td>
                  <Badge tone={orderStatusTone[o.status]}>{t(`orders.STATUS.${o.status}`)}</Badge>
                </Td>
                <Td>
                  <Badge tone={collectionTone[o.collectionStatus]}>{t(`orders.COLLECTION.${o.collectionStatus}`)}</Badge>
                </Td>
                <Td className="text-sm">
                  {o.shippingCompany?.name ?? '—'}
                  {o.trackingNumber && <div className="text-xs text-stone-500">{o.trackingNumber}</div>}
                </Td>
                <Td className="font-semibold tabular">{formatMoney(o.grandTotal, locale)}</Td>
              </LinkRow>
            ))}
          </tbody>
        </Table>
        <ListState
          query={list}
          empty={list.data?.items.length === 0}
          emptyAction={
            !f.q && !f.status ? (
              <Button onClick={() => navigate('/orders/new')}>
                <Plus />
                {t('orders.new')}
              </Button>
            ) : undefined
          }
        />
      </Card>
    </div>
  );
}

// ───────────────────────── new order ─────────────────────────

interface Line {
  key: string;
  variantId: string;
  label: string;
  code: number;
  price: number;
  quantity: string;
  discount: string;
}

function CustomerSearch({ onPick }: { onPick: (c: Customer) => void }) {
  const { t } = useTranslation();
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    const h = setTimeout(() => setDebounced(q.trim()), 250);
    return () => clearTimeout(h);
  }, [q]);
  const res = useQuery({
    queryKey: ['customers', 'pick', debounced],
    queryFn: ({ signal }) => api.get<Page<Customer>>(`/customers?pageSize=8&status=ACTIVE&q=${encodeURIComponent(debounced)}`, signal),
    enabled: debounced.length >= 2,
  });
  return (
    <div className="relative">
      <Input placeholder={t('orders.pickCustomer')} value={q} onChange={(e) => setQ(e.target.value)} />
      {debounced.length >= 2 && !!res.data?.items.length && (
        <div className="absolute z-20 mt-1 w-full rounded-md border border-stone-200 bg-surface shadow-lg">
          {res.data.items.map((c) => (
            <button
              key={c.id}
              type="button"
              className="flex w-full justify-between px-3 py-2 text-start text-sm hover:bg-tint/50"
              onClick={() => {
                onPick(c);
                setQ('');
              }}
            >
              <span>
                {c.name} <span className="text-stone-500">#{c.code}</span>
              </span>
              <span dir="ltr" className="tabular text-stone-500">
                {displayPhone(c.phone)}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function OrderFormPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const zones = useZones();
  const [f, setF] = useState({
    source: 'PHONE',
    externalOrderId: '',
    customerId: '',
    customerName: '',
    phone: '',
    phone2: '',
    governorate: 'القاهرة',
    area: '',
    address: '',
    orderDiscount: '',
    shippingFee: '',
    customerNotes: '',
    internalNotes: '',
  });
  const [lines, setLines] = useState<Line[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const feeOf = (gov: string) => zones.data?.find((z) => z.governorate === gov)?.customerFee ?? null;
  useEffect(() => {
    // Suggest the governorate's fee until the user types their own.
    const fee = feeOf(f.governorate);
    if (fee && !f.shippingFee) setF((x) => ({ ...x, shippingFee: Number(fee).toString() }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zones.data]);

  const pickCustomer = async (c: Customer) => {
    const full = await api.get<Customer>(`/customers/${c.id}`);
    const a = full.addresses.find((x) => x.isDefault) ?? full.addresses[0];
    const gov = a?.governorate ?? f.governorate;
    setF({ ...f, customerId: c.id, customerName: c.name, phone: displayPhone(c.phone), phone2: c.phone2 ? displayPhone(c.phone2) : '', governorate: gov, area: a?.area ?? '', address: a?.address ?? '', shippingFee: feeOf(gov) ? Number(feeOf(gov)).toString() : f.shippingFee });
  };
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
          price: Number(p.variant.salePrice),
          quantity: '1',
          discount: '',
        },
      ];
    });
  const upd = (l: Line, patch: Partial<Line>) => setLines((ls) => ls.map((x) => (x === l ? { ...x, ...patch } : x)));
  const totals = useMemo(() => {
    const sub = lines.reduce((a, l) => a + Number(l.quantity || 0) * l.price, 0);
    const disc = lines.reduce((a, l) => a + Number(l.discount || 0), 0) + Number(f.orderDiscount || 0);
    return { sub, disc, grand: sub - disc + Number(f.shippingFee || 0) };
  }, [lines, f.orderDiscount, f.shippingFee]);

  // Shipping settings: free shipping from an items total (0 = off). Switches the fee to 0 and back as lines change.
  const freeFrom = useQuery({ queryKey: ['settings', 'shipping.rules'], queryFn: ({ signal }) => api.get<{ value: { freeShippingFrom: number } }>('/settings/shipping.rules', signal).then((r) => r.value.freeShippingFrom) }).data ?? 0;
  const isFree = freeFrom > 0 && totals.sub - totals.disc >= freeFrom;
  useEffect(() => {
    if (freeFrom <= 0) return;
    if (isFree) setF((x) => (x.shippingFee === '0' ? x : { ...x, shippingFee: '0' }));
    else setF((x) => (x.shippingFee === '0' && feeOf(x.governorate) ? { ...x, shippingFee: Number(feeOf(x.governorate)).toString() } : x));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isFree, freeFrom]);

  // UX: say why the order cannot be saved yet instead of a silent disabled button.
  const blocker = lines.length === 0 ? t('ux.addItemsFirst') : !f.customerName.trim() || !f.phone.trim() || f.address.trim().length < 5 ? t('ux.fillContact') : null;
  const save = useMutation({
    mutationFn: () =>
      api.post<{ id: string; number: string }>('/orders', {
        source: f.source,
        externalOrderId: f.externalOrderId || null,
        customerId: f.customerId || null,
        customerName: f.customerName,
        phone: f.phone,
        phone2: f.phone2 || null,
        governorate: f.governorate,
        area: f.area || null,
        address: f.address,
        shippingFee: f.shippingFee || '0',
        orderDiscount: Number(f.orderDiscount) > 0 ? { type: 'AMOUNT', value: f.orderDiscount } : null,
        customerNotes: f.customerNotes || null,
        internalNotes: f.internalNotes || null,
        items: lines.map((l) => ({ variantId: l.variantId, quantity: Number(l.quantity), discount: Number(l.discount) > 0 ? { type: 'AMOUNT', value: l.discount } : null })),
      }),
    onSuccess: (r) => {
      toast.success(t('orders.created', { number: r.number }));
      void qc.invalidateQueries({ queryKey: ['orders'] });
      navigate(`/orders/${r.id}`);
    },
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });

  return (
    <div className="mx-auto grid max-w-7xl gap-4">
      <PageHeader title={t('orders.new')} />
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_24rem]">
        <Card>
          <CardHeader>
            <CardTitle>{t('orders.items')}</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            <ProductPicker onPick={add} placeholder={t('orders.addItem')} autoFocus />
            <Table>
              <thead>
                <Tr className="hover:bg-transparent">
                  <Th>{t('orders.product')}</Th>
                  <Th className="w-24">{t('orders.qty')}</Th>
                  <Th>{t('orders.price')}</Th>
                  <Th className="w-28">{t('orders.discount')}</Th>
                  <Th>{t('orders.lineTotal')}</Th>
                  <Th className="w-10" />
                </Tr>
              </thead>
              <tbody>
                {lines.map((l, n) => (
                  <Tr key={l.key} className="hover:bg-transparent">
                    <Td>
                      <div className="font-medium">{l.label}</div>
                      <div className="text-xs text-stone-500 tabular">{l.code}</div>
                      {errors[`items.${n}.quantity`] && <div className="text-xs text-red-700">{errors[`items.${n}.quantity`]}</div>}
                    </Td>
                    <Td>
                      <Input dir="ltr" inputMode="numeric" value={l.quantity} onChange={(e) => upd(l, { quantity: e.target.value.replace(/\D/g, '') })} />
                    </Td>
                    <Td className="tabular">{formatMoney(l.price, locale)}</Td>
                    <Td>
                      <Input dir="ltr" inputMode="decimal" value={l.discount} onChange={(e) => upd(l, { discount: e.target.value })} />
                    </Td>
                    <Td className="font-semibold tabular">{formatMoney(Number(l.quantity || 0) * l.price - Number(l.discount || 0), locale)}</Td>
                    <Td>
                      <Button size="icon" variant="ghost" aria-label={t('common.delete')} title={t('common.delete')} onClick={() => setLines(lines.filter((x) => x !== l))}>
                        <Trash2 />
                      </Button>
                    </Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t('orders.orderDiscount')}>
                <Input dir="ltr" inputMode="decimal" value={f.orderDiscount} onChange={(e) => setF({ ...f, orderDiscount: e.target.value })} />
              </Field>
              <Field label={t('orders.shippingFee')} error={errors.shippingFee} hint={isFree ? t('orders.freeShipping', { amount: formatMoney(freeFrom, locale) }) : undefined}>
                <Input dir="ltr" inputMode="decimal" value={f.shippingFee} onChange={(e) => setF({ ...f, shippingFee: e.target.value })} />
              </Field>
            </div>
            <div className="grid gap-1 rounded-md bg-tint/40 p-3 text-sm">
              <div className="flex justify-between">
                <span>{t('orders.subtotal')}</span>
                <span className="tabular">{formatMoney(totals.sub, locale)}</span>
              </div>
              {totals.disc > 0 && (
                <div className="flex justify-between text-red-700">
                  <span>{t('orders.discount')}</span>
                  <span className="tabular">−{formatMoney(totals.disc, locale)}</span>
                </div>
              )}
              <div className="flex justify-between">
                <span>{t('orders.shippingFee')}</span>
                <span className="tabular">{formatMoney(Number(f.shippingFee || 0), locale)}</span>
              </div>
              <div className="flex justify-between border-t border-stone-200 pt-1 text-lg font-bold">
                <span>{t('orders.grandTotal')}</span>
                <span className="tabular">{formatMoney(totals.grand, locale)}</span>
              </div>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>{t('orders.contact')}</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3">
            <CustomerSearch onPick={(c) => void pickCustomer(c)} />
            <Field label={t('customers.name')} error={errors.customerName}>
              <Input value={f.customerName} onChange={(e) => setF({ ...f, customerName: e.target.value })} />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label={t('customers.phone')} error={errors.phone}>
                <Input dir="ltr" inputMode="tel" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value, customerId: '' })} />
              </Field>
              <Field label={t('customers.phone2')} error={errors.phone2}>
                <Input dir="ltr" inputMode="tel" value={f.phone2} onChange={(e) => setF({ ...f, phone2: e.target.value })} />
              </Field>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <Field label={t('customers.governorate')} error={errors.governorate}>
                <Select
                  value={f.governorate}
                  onChange={(e) => {
                    const fee = feeOf(e.target.value);
                    setF({ ...f, governorate: e.target.value, shippingFee: fee ? Number(fee).toString() : f.shippingFee });
                  }}
                >
                  {EGYPT_GOVERNORATES.map((g) => (
                    <option key={g}>{g}</option>
                  ))}
                </Select>
              </Field>
              <Field label={t('customers.area')}>
                <Input value={f.area} onChange={(e) => setF({ ...f, area: e.target.value })} />
              </Field>
            </div>
            <Field label={t('customers.address')} error={errors.address}>
              <Input value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label={t('orders.source')}>
                <Select value={f.source} onChange={(e) => setF({ ...f, source: e.target.value })}>
                  {['PHONE', 'SOCIAL_MEDIA', 'WEBSITE', 'OTHER'].map((s) => (
                    <option key={s} value={s}>
                      {t(`orders.SOURCE.${s}` as never)}
                    </option>
                  ))}
                </Select>
              </Field>
              {f.source === 'WEBSITE' && (
                <Field label={t('orders.externalId')} error={errors.externalOrderId}>
                  <Input dir="ltr" value={f.externalOrderId} onChange={(e) => setF({ ...f, externalOrderId: e.target.value })} />
                </Field>
              )}
            </div>
            <Field label={t('orders.customerNotes')}>
              <Input value={f.customerNotes} onChange={(e) => setF({ ...f, customerNotes: e.target.value })} />
            </Field>
            <Field label={t('orders.internalNotes')}>
              <Input value={f.internalNotes} onChange={(e) => setF({ ...f, internalNotes: e.target.value })} />
            </Field>
            {blocker && <p className="text-sm text-stone-500">{blocker}</p>}
            <Button className="h-11" disabled={save.isPending || !!blocker} onClick={() => (setErrors({}), save.mutate())}>
              {t('orders.create')}
            </Button>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

// ───────────────────────── detail & actions ─────────────────────────

/** The happy path shown in the stepper. */
const FLOW: OrderStatus[] = ['NEW', 'CONFIRMED', 'READY_TO_SHIP', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED'];
function stepOf(o: OrderDetail): number {
  const at = (st: OrderStatus): number => {
    if (st === 'PREPARING' || st === 'READY_TO_SHIP') return 2;
    if (st === 'DELIVERED' || st === 'RETURNED_PARTIAL') return FLOW.length; // all done
    if (st === 'REJECTED' || st === 'RETURNED_FULL') return 4;
    const i = FLOW.indexOf(st);
    return i < 0 ? 0 : i;
  };
  if (o.status === 'CANCELLED' || o.status === 'CONFLICT') {
    // Show the failure where the order stopped.
    const before = [...o.statusHistory].reverse().find((h) => h.toStatus === o.status)?.fromStatus;
    return before ? at(before) : 0;
  }
  return at(o.status);
}

type DialogKind ='confirm' | 'ship' | 'deliver' | 'reject' | 'return' | 'cancel' | 'pay' | 'refund' | 'edit' | null;

export function OrderDetailPage() {
  const { id = '' } = useParams();
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const { can } = useAuth();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['order', id], queryFn: ({ signal }) => api.get<OrderDetail>(`/orders/${id}`, signal) });
  const [dialog, setDialog] = useState<DialogKind>(null);
  const refresh = () => {
    for (const k of ['order', 'orders', 'carriers', 'treasury-accounts', 'financial-accounts']) void qc.invalidateQueries({ queryKey: [k] });
  };
  const simple = useMutation({
    mutationFn: (status: 'PREPARING' | 'READY_TO_SHIP' | 'OUT_FOR_DELIVERY') => api.post(`/orders/${id}/status`, { status }),
    onSuccess: refresh,
    onError: (e) => errorToast(e, t('common.error')),
  });
  const o = q.data;
  if (!o) return <ListState query={q} empty={false} />;
  const s = o.status;
  const pending = o.items.reduce((a, i) => a + i.quantity - i.deliveredQty - i.returnedQty, 0);
  const shipped = !['NEW', 'CONFIRMED', 'PREPARING', 'READY_TO_SHIP', 'CANCELLED', 'CONFLICT'].includes(s);
  const actions: { key: string; label: string; icon: ReactNode; onClick: () => void; variant?: 'outline' | 'destructive'; show: boolean }[] = [
    { key: 'confirm', label: t('orders.actions.confirm'), icon: <CheckCircle2 />, onClick: () => setDialog('confirm'), show: s === 'NEW' || s === 'CONFLICT' },
    { key: 'prep', label: t('orders.actions.PREPARING'), icon: <Package />, onClick: () => simple.mutate('PREPARING'), variant: 'outline', show: s === 'CONFIRMED' },
    { key: 'ready', label: t('orders.actions.READY_TO_SHIP'), icon: <Package />, onClick: () => simple.mutate('READY_TO_SHIP'), variant: 'outline', show: s === 'CONFIRMED' || s === 'PREPARING' },
    { key: 'ship', label: t('orders.actions.ship'), icon: <Truck />, onClick: () => setDialog('ship'), show: ['CONFIRMED', 'PREPARING', 'READY_TO_SHIP'].includes(s) },
    { key: 'out', label: t('orders.actions.OUT_FOR_DELIVERY'), icon: <Truck />, onClick: () => simple.mutate('OUT_FOR_DELIVERY'), variant: 'outline', show: s === 'SHIPPED' },
    { key: 'deliver', label: t('orders.actions.deliver'), icon: <CheckCircle2 />, onClick: () => setDialog('deliver'), show: s === 'SHIPPED' || s === 'OUT_FOR_DELIVERY' },
    { key: 'reject', label: t('orders.actions.reject'), icon: <XCircle />, onClick: () => setDialog('reject'), variant: 'outline', show: s === 'SHIPPED' || s === 'OUT_FOR_DELIVERY' },
    // When the parcel was refused or partly delivered, receiving the return IS the next step: make it the primary button.
    { key: 'return', label: t('orders.actions.receiveReturn'), icon: <RotateCcw />, onClick: () => setDialog('return'), variant: s === 'REJECTED' || s === 'DELIVERED' ? undefined : 'outline', show: pending > 0 && ['REJECTED', 'DELIVERED', 'SHIPPED', 'OUT_FOR_DELIVERY'].includes(s) && shipped },
    { key: 'pay', label: t('orders.actions.pay'), icon: <Wallet />, onClick: () => setDialog('pay'), variant: 'outline', show: ['NEW', 'CONFIRMED', 'PREPARING', 'READY_TO_SHIP', 'SHIPPED', 'OUT_FOR_DELIVERY'].includes(s) && Number(o.prepaidAmount) < Number(o.grandTotal) },
    { key: 'refund', label: t('orders.actions.refund'), icon: <Wallet />, onClick: () => setDialog('refund'), variant: 'outline', show: Number(o.refundable) > 0 && can('sales.return.create') },
    { key: 'edit', label: t('orders.actions.edit'), icon: <Pencil />, onClick: () => setDialog('edit'), variant: 'outline', show: ['NEW', 'CONFIRMED', 'PREPARING', 'READY_TO_SHIP'].includes(s) },
    { key: 'cancel', label: t('orders.actions.cancel'), icon: <Ban />, onClick: () => setDialog('cancel'), variant: 'destructive', show: ['NEW', 'CONFIRMED', 'PREPARING', 'READY_TO_SHIP', 'CONFLICT'].includes(s) },
  ];
  const money = (v: string | number) => formatMoney(v, locale);
  return (
    <div className="mx-auto grid max-w-7xl gap-4">
      <ShippingLabel o={o} />
      <PageHeader
        title={`${t('orders.number')} ${o.number}`}
        subtitle={`${formatDateTime(o.createdAt, locale)} · ${t(`orders.SOURCE.${o.source}` as never)}${o.externalOrderId ? ` · ${o.externalOrderId}` : ''}${o.createdByName ? ` · ${o.createdByName}` : ''}`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {s !== 'CANCELLED' && (
              <Button variant="outline" size="sm" onClick={() => window.print()}>
                <Printer />
                {t('orders.printLabel')}
              </Button>
            )}
            <Badge tone={orderStatusTone[s]} className="px-3 py-1 text-sm">
              {t(`orders.STATUS.${s}`)}
            </Badge>
            <Badge tone={collectionTone[o.collectionStatus]} className="px-3 py-1 text-sm">
              {t(`orders.COLLECTION.${o.collectionStatus}`)}
            </Badge>
          </div>
        }
      />
      <Card>
        <CardContent className="grid gap-4 pt-5">
          <Stepper steps={FLOW.map((k) => ({ key: k, label: t(`orders.STATUS.${k}`) }))} current={stepOf(o)} failed={['CANCELLED', 'REJECTED', 'RETURNED_FULL', 'CONFLICT'].includes(s) ? t(`orders.STATUS.${s}`) : null} />
          <div className="flex flex-wrap gap-2">
            {/* Forward actions first; the destructive one stands apart at the far end. */}
            {actions
              .filter((a) => a.show && a.variant !== 'destructive')
              .map((a) => (
                <Button key={a.key} variant={a.variant} disabled={simple.isPending} onClick={a.onClick}>
                  {a.icon}
                  {a.label}
                </Button>
              ))}
            {actions
              .filter((a) => a.show && a.variant === 'destructive')
              .map((a) => (
                <Button key={a.key} variant="outline" className="ms-auto border-red-200 text-red-700 hover:bg-red-50" onClick={a.onClick}>
                  {a.icon}
                  {a.label}
                </Button>
              ))}
          </div>
        </CardContent>
      </Card>
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="grid content-start gap-4">
          <Card>
            <Table>
              <thead>
                <Tr className="hover:bg-transparent">
                  <Th>{t('orders.product')}</Th>
                  <Th>{t('orders.qty')}</Th>
                  {shipped && <Th>{t('orders.delivered')}</Th>}
                  {shipped && <Th>{t('orders.returned')}</Th>}
                  <Th>{t('orders.price')}</Th>
                  <Th>{t('orders.discount')}</Th>
                  <Th>{t('orders.lineTotal')}</Th>
                </Tr>
              </thead>
              <tbody>
                {o.items.map((i) => (
                  <Tr key={i.id}>
                    <Td>
                      <div className="font-medium">{i.nameSnapshot}</div>
                      <div className="text-xs text-stone-500 tabular">
                        {i.variant.product.code}
                        {i.variant.barcodes[0] && i.variant.barcodes[0].value !== String(i.variant.product.code) ? ` · ${i.variant.barcodes[0].value}` : ''}
                      </div>
                    </Td>
                    <Td className="tabular">{i.quantity}</Td>
                    {shipped && <Td className="tabular text-sage">{i.deliveredQty || ''}</Td>}
                    {shipped && <Td className="tabular text-red-700">{i.returnedQty || ''}</Td>}
                    <Td className="tabular">{money(i.unitPrice)}</Td>
                    <Td className="tabular">{Number(i.discount) ? money(i.discount) : ''}</Td>
                    <Td className="font-semibold tabular">{money(i.netTotal)}</Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
            <CardContent className="grid gap-1 border-t border-stone-200 pt-3 text-sm">
              <Row label={t('orders.subtotal')} value={money(o.itemsTotal)} />
              {Number(o.discountTotal) > 0 && <Row label={t('orders.discount')} value={`−${money(o.discountTotal)}`} className="text-red-700" />}
              <Row label={t('orders.shippingFee')} value={money(o.shippingFee)} />
              <Row label={t('orders.grandTotal')} value={money(o.grandTotal)} className="text-base font-bold" />
              {Number(o.voucherApplied) > 0 && <Row label={t('orders.voucher', { code: o.voucher?.code ?? '' })} value={money(o.voucherApplied)} className="text-sage" />}
              {Number(o.prepaidAmount) > Number(o.voucherApplied) && <Row label={t('orders.prepaid')} value={money(Number(o.prepaidAmount) - Number(o.voucherApplied))} className="text-sage" />}
              {Number(o.codDue) > 0 && <Row label={t('orders.codDue')} value={money(o.codDue)} className="font-semibold" />}
              {!shipped && s !== 'CANCELLED' && <Row label={t('orders.remaining')} value={money(Number(o.grandTotal) - Number(o.prepaidAmount))} />}
              {Number(o.costTotal) > 0 && can('products.view_cost') && <Row label={t('orders.cost')} value={money(o.costTotal)} className="text-stone-500" />}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>{t('orders.history')}</CardTitle>
            </CardHeader>
            <CardContent>
              <ol className="grid gap-3 border-s-2 border-stone-200 ps-4">
                {o.statusHistory.map((h) => (
                  <li key={h.id} className="relative text-sm">
                    <span className="absolute -start-[1.4rem] top-1.5 size-2.5 rounded-full bg-gold" />
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={orderStatusTone[h.toStatus]}>{t(`orders.STATUS.${h.toStatus}`)}</Badge>
                      {h.collectionStatus && <Badge tone={collectionTone[h.collectionStatus]}>{t(`orders.COLLECTION.${h.collectionStatus}`)}</Badge>}
                      <span className="text-xs text-stone-500 tabular">{formatDateTime(h.createdAt, locale)}</span>
                      <span className="text-xs text-stone-500">{h.userName}</span>
                    </div>
                    {h.note && <div className="mt-0.5 text-stone-600">{h.note}</div>}
                  </li>
                ))}
              </ol>
            </CardContent>
          </Card>
        </div>
        <div className="grid content-start gap-4">
          <Card>
            <CardHeader>
              <CardTitle>{t('orders.contact')}</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-1 text-sm">
              <div className="font-semibold">
                {o.customer ? (
                  <Link className="text-gold hover:underline" to={`/customers/${o.customer.id}`}>
                    {o.customerName}
                  </Link>
                ) : (
                  o.customerName
                )}
              </div>
              <div dir="ltr" className="text-end tabular">
                {displayPhone(o.phone)}
                {o.phone2 ? ` / ${displayPhone(o.phone2)}` : ''}
              </div>
              <div>
                {o.governorate}
                {o.area ? `، ${o.area}` : ''}
              </div>
              <div className="text-stone-600">{o.address}</div>
              {o.customerNotes && <div className="mt-2 rounded bg-champagne/40 p-2">{o.customerNotes}</div>}
              {o.internalNotes && <div className="mt-1 rounded bg-stone-100 p-2 text-stone-600">{o.internalNotes}</div>}
              {o.cancelReason && <div className="mt-1 text-red-700">{o.cancelReason}</div>}
            </CardContent>
          </Card>
          {(o.shippingCompany || o.invoice || o.settlementLines.length > 0) && (
            <Card>
              <CardContent className="grid gap-1 pt-5 text-sm">
                {o.shippingCompany && <Row label={t('orders.carrier')} value={o.shippingCompany.name} />}
                {o.trackingNumber && <Row label={t('orders.tracking')} value={o.trackingNumber} />}
                {o.shippingCost && <Row label={t('orders.shippingCost')} value={money(o.shippingCost)} />}
                {o.invoice && (
                  <Row
                    label={t('orders.invoice')}
                    value={
                      <Link className="text-gold hover:underline" to={`/invoices/${o.invoice.id}`}>
                        {o.invoice.number}
                      </Link>
                    }
                  />
                )}
                {o.invoice && Number(o.invoice.returnedTotal) > 0 && <Row label={t('orders.returnedAfter')} value={<span className="text-red-700">{money(o.invoice.returnedTotal)}</span>} />}
                {o.invoice?.returnable && (
                  <Link className="mt-2 inline-flex items-center gap-1 text-sm font-medium text-gold hover:underline" to={`/invoices/${o.invoice.id}?return=1`}>
                    <Undo2 className="size-4" />
                    {t('orders.returnAfterDelivery')}
                  </Link>
                )}
                {o.settlementLines.map((l) => (
                  <Row key={l.id} label={t('orders.settlement')} value={`${l.settlement.number} · ${formatDate(l.settlement.settlementDate, locale)}`} />
                ))}
              </CardContent>
            </Card>
          )}
          {o.payments.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>{t('orders.payments')}</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-2 text-sm">
                {o.payments.map((p) => (
                  <div key={p.id} className="flex justify-between">
                    <span>
                      {locale === 'en' && p.method.nameEn ? p.method.nameEn : p.method.nameAr} · {p.financialAccount.name}
                      <div className="text-xs text-stone-500">
                        {formatDateTime(p.createdAt, locale)} {p.reference ?? ''}
                      </div>
                    </span>
                    <span className={cn('font-semibold tabular', Number(p.amount) < 0 && 'text-red-700')}>{money(p.amount)}</span>
                  </div>
                ))}
              </CardContent>
            </Card>
          )}
        </div>
      </div>
      {(dialog === 'confirm' || dialog === 'reject' || dialog === 'return' || dialog === 'cancel') && <NoteDialog kind={dialog} order={o} onClose={() => setDialog(null)} onDone={refresh} />}
      {dialog === 'ship' && <ShipDialog order={o} onClose={() => setDialog(null)} onDone={refresh} />}
      {dialog === 'deliver' && <DeliverDialog order={o} onClose={() => setDialog(null)} onDone={refresh} />}
      {(dialog === 'pay' || dialog === 'refund') && <MoneyDialog kind={dialog} order={o} onClose={() => setDialog(null)} onDone={refresh} />}
      {dialog === 'edit' && <EditDialog order={o} onClose={() => setDialog(null)} onDone={refresh} />}
    </div>
  );
}

function Row({ label, value, className }: { label: string; value: ReactNode; className?: string }) {
  return (
    <div className={cn('flex justify-between gap-3', className)}>
      <span className="text-stone-500">{label}</span>
      <span className="tabular">{value}</span>
    </div>
  );
}

function NoteDialog({ kind, order, onClose, onDone }: { kind: 'confirm' | 'reject' | 'return' | 'cancel'; order: OrderDetail; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const [note, setNote] = useState('');
  const meta = {
    confirm: { title: t('orders.actions.confirm'), hint: t('orders.confirmHint'), path: 'confirm', body: { note: note || null } },
    reject: { title: t('orders.actions.reject'), hint: null, path: 'reject', body: { note: note || null } },
    return: { title: t('orders.actions.receiveReturn'), hint: t('orders.returnHint'), path: 'return', body: { note: note || null } },
    cancel: { title: t('orders.actions.cancel'), hint: null, path: 'cancel', body: { reason: note } },
  }[kind];
  const save = useMutation({
    mutationFn: () => api.post(`/orders/${order.id}/${meta.path}`, meta.body),
    onSuccess: () => {
      toast.success(t('orders.saved'));
      onDone();
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{meta.title}</DialogTitle>
          {meta.hint && <DialogDescription>{meta.hint}</DialogDescription>}
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Field label={kind === 'cancel' ? t('orders.reason') : t('orders.note')}>
            <Input autoFocus value={note} onChange={(e) => setNote(e.target.value)} required={kind === 'cancel'} minLength={kind === 'cancel' ? 3 : undefined} />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" variant={kind === 'cancel' ? 'destructive' : undefined} disabled={save.isPending}>
              {meta.title}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ShipDialog({ order, onClose, onDone }: { order: OrderDetail; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const carriers = useCarriers();
  const active = (carriers.data ?? []).filter((c) => c.status === 'ACTIVE');
  const [f, setF] = useState({ shippingCompanyId: '', trackingNumber: '', shippingCost: '' });
  const companyId = f.shippingCompanyId || active[0]?.id || '';
  const save = useMutation({
    mutationFn: () => api.post(`/orders/${order.id}/ship`, { shippingCompanyId: companyId, trackingNumber: f.trackingNumber || null, shippingCost: f.shippingCost || null }),
    onSuccess: () => {
      toast.success(t('orders.saved'));
      onDone();
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('orders.actions.ship')}</DialogTitle>
          <DialogDescription>{t('orders.shipHint')}</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Field label={t('orders.carrier')}>
            <Select value={companyId} onChange={(e) => setF({ ...f, shippingCompanyId: e.target.value })} required>
              {active.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
          </Field>
          {active.length === 0 && !carriers.isLoading && (
            <p className="rounded-md bg-champagne/40 p-3 text-sm">
              {t('ux.noCarrierYet')}{' '}
              <Link to="/carriers" className="font-medium text-gold hover:underline">
                {t('carriers.newCompany')}
              </Link>
            </p>
          )}
          <p className="text-xs text-stone-500">{t('ux.irreversible')}</p>
          <Field label={t('orders.tracking')}>
            <Input dir="ltr" autoFocus value={f.trackingNumber} onChange={(e) => setF({ ...f, trackingNumber: e.target.value })} />
          </Field>
          <Field label={t('orders.shippingCost')}>
            <Input dir="ltr" inputMode="decimal" value={f.shippingCost} onChange={(e) => setF({ ...f, shippingCost: e.target.value })} />
          </Field>
          <DialogFooter>
            <Button type="submit" disabled={save.isPending || !companyId}>
              {t('orders.actions.ship')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeliverDialog({ order, onClose, onDone }: { order: OrderDetail; onClose: () => void; onDone: () => void }) {
  const { t, i18n } = useTranslation();
  const [qty, setQty] = useState<Record<string, string>>(Object.fromEntries(order.items.map((i) => [i.id, String(i.quantity)])));
  // Display estimate (the server computes the exact invoice to the cent).
  const value = order.items.reduce((a, i) => a + (Number(i.netTotal) * Number(qty[i.id] || 0)) / i.quantity, 0) + Number(order.shippingFee);
  const save = useMutation({
    mutationFn: () => api.post<{ invoiceNumber: string }>(`/orders/${order.id}/deliver`, { items: order.items.map((i) => ({ itemId: i.id, quantity: Number(qty[i.id] || 0) })) }),
    onSuccess: (r) => {
      toast.success(t('orders.invoiceCreated', { number: r.invoiceNumber }));
      onDone();
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('orders.actions.deliver')}</DialogTitle>
          <DialogDescription>{t('orders.deliverHint')}</DialogDescription>
        </DialogHeader>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th>{t('orders.product')}</Th>
              <Th>{t('orders.shipped')}</Th>
              <Th className="w-28">{t('orders.deliveredQty')}</Th>
            </Tr>
          </thead>
          <tbody>
            {order.items.map((i) => (
              <Tr key={i.id} className="hover:bg-transparent">
                <Td>{i.nameSnapshot}</Td>
                <Td className="tabular">{i.quantity}</Td>
                <Td>
                  <Input
                    dir="ltr"
                    inputMode="numeric"
                    aria-label={`${t('orders.deliveredQty')} — ${i.nameSnapshot}`}
                    value={qty[i.id]}
                    onChange={(e) => {
                      const n = e.target.value.replace(/\D/g, '');
                      // Prevent the error instead of reporting it: never more than was shipped.
                      setQty({ ...qty, [i.id]: n === '' ? '' : String(Math.min(Number(n), i.quantity)) });
                    }}
                  />
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
        <div className="rounded-md bg-champagne/40 p-3 text-sm dark:bg-gold/10">
          <div className="font-medium">{t('ux.deliverSummary', { value: formatMoney(value, i18n.language as Locale) })}</div>
          <div className="text-stone-600">{t('ux.irreversible')}</div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button disabled={save.isPending} onClick={() => save.mutate()}>
            {t('orders.actions.deliver')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function MoneyDialog({ kind, order, onClose, onDone }: { kind: 'pay' | 'refund'; order: OrderDetail; onClose: () => void; onDone: () => void }) {
  const { t, i18n } = useTranslation();
  const methods = useQuery({ queryKey: ['payment-methods'], queryFn: ({ signal }) => api.get<{ id: string; kind: string; nameAr: string; nameEn: string | null }[]>('/pos/payment-methods', signal) });
  const max = kind === 'pay' ? Number(order.grandTotal) - Number(order.prepaidAmount) : Number(order.refundable);
  const [f, setF] = useState({ methodId: '', amount: max.toFixed(2), reference: '' });
  const methodId = f.methodId || methods.data?.[0]?.id || '';
  const save = useMutation({
    mutationFn: () => api.post(`/orders/${order.id}/${kind === 'pay' ? 'payments' : 'refunds'}`, { methodId, amount: f.amount, reference: f.reference || null }),
    onSuccess: () => {
      toast.success(t('orders.saved'));
      onDone();
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{kind === 'pay' ? t('orders.actions.pay') : t('orders.actions.refund')}</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Field label={t('orders.method')}>
            <Select value={methodId} onChange={(e) => setF({ ...f, methodId: e.target.value })}>
              {methods.data?.map((m) => (
                <option key={m.id} value={m.id}>
                  {i18n.language === 'en' && m.nameEn ? m.nameEn : m.nameAr}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t('orders.amount')}>
            <Input dir="ltr" inputMode="decimal" autoFocus value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} required />
          </Field>
          <Field label={t('orders.reference')}>
            <Input dir="ltr" value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} />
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

function EditDialog({ order, onClose, onDone }: { order: OrderDetail; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const [f, setF] = useState({
    customerName: order.customerName,
    phone: displayPhone(order.phone),
    phone2: order.phone2 ? displayPhone(order.phone2) : '',
    governorate: order.governorate,
    area: order.area ?? '',
    address: order.address,
    shippingFee: Number(order.shippingFee).toString(),
    internalNotes: order.internalNotes ?? '',
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: () => api.patch(`/orders/${order.id}`, { ...f, phone2: f.phone2 || null, area: f.area || null, internalNotes: f.internalNotes || null, version: order.version }),
    onSuccess: () => {
      toast.success(t('orders.saved'));
      onDone();
      onClose();
    },
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('orders.actions.edit')}</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            setErrors({});
            save.mutate();
          }}
        >
          <Field label={t('customers.name')} error={errors.customerName}>
            <Input value={f.customerName} onChange={(e) => setF({ ...f, customerName: e.target.value })} />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label={t('customers.phone')} error={errors.phone}>
              <Input dir="ltr" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} />
            </Field>
            <Field label={t('customers.phone2')}>
              <Input dir="ltr" value={f.phone2} onChange={(e) => setF({ ...f, phone2: e.target.value })} />
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label={t('customers.governorate')}>
              <Select value={f.governorate} onChange={(e) => setF({ ...f, governorate: e.target.value })}>
                {EGYPT_GOVERNORATES.map((g) => (
                  <option key={g}>{g}</option>
                ))}
              </Select>
            </Field>
            <Field label={t('customers.area')}>
              <Input value={f.area} onChange={(e) => setF({ ...f, area: e.target.value })} />
            </Field>
          </div>
          <Field label={t('customers.address')} error={errors.address}>
            <Input value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label={t('orders.shippingFee')} error={errors.shippingFee}>
              <Input dir="ltr" value={f.shippingFee} onChange={(e) => setF({ ...f, shippingFee: e.target.value })} />
            </Field>
            <Field label={t('orders.internalNotes')}>
              <Input value={f.internalNotes} onChange={(e) => setF({ ...f, internalNotes: e.target.value })} />
            </Field>
          </div>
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

function Barcode({ value }: { value: string }) {
  const ref = useRef<SVGSVGElement>(null);
  useEffect(() => {
    if (ref.current) JsBarcode(ref.current, value, { format: 'CODE128', displayValue: true, fontSize: 14, margin: 0, height: 50, width: 2, background: 'transparent' });
  }, [value]);
  return <svg ref={ref} style={{ maxWidth: '100%' }} />;
}

/** 100 × 150 mm courier label (the usual thermal label size): receiver large, amount to collect large, scannable order number. */
function ShippingLabel({ o }: { o: OrderDetail }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const company = useCompany().data;
  const pieces = o.items.reduce((a, i) => a + i.quantity, 0);
  // What the courier collects at the door: the order total minus what the customer already paid (deposit / online).
  // (codDue is only set once the order is delivered, so it cannot be used on a label printed before shipping.)
  const collect = Math.max(0, Number(o.grandTotal) - Number(o.prepaidAmount));
  const box = { border: '1px solid #000', padding: '2mm', marginBottom: '2mm' } as const;
  return (
    <PrintArea size="100mm 150mm" margin="4mm">
      <div style={{ fontSize: 11, lineHeight: 1.35 }}>
        <div style={{ ...box, display: 'flex', justifyContent: 'space-between', gap: 6 }}>
          <div>
            <div style={{ fontSize: 9 }}>{t('orders.labelFrom')}</div>
            <div style={{ fontWeight: 700 }}>{company?.nameAr ?? ''}</div>
            <div dir="ltr" style={{ textAlign: 'start' }}>{company?.phone ?? ''}</div>
          </div>
          <div style={{ textAlign: 'end' }}>
            <div>{formatDate(o.createdAt, locale)}</div>
            {o.shippingCompany && <div style={{ fontWeight: 700 }}>{o.shippingCompany.name}</div>}
            {o.trackingNumber && <div dir="ltr">{o.trackingNumber}</div>}
          </div>
        </div>
        <div style={box}>
          <div style={{ fontSize: 9 }}>{t('orders.labelTo')}</div>
          <div style={{ fontSize: 16, fontWeight: 700 }}>{o.customerName}</div>
          <div dir="ltr" style={{ fontSize: 14, fontWeight: 700, textAlign: 'start' }}>
            {displayPhone(o.phone)}
            {o.phone2 ? ` / ${displayPhone(o.phone2)}` : ''}
          </div>
          <div style={{ fontWeight: 700 }}>
            {o.governorate}
            {o.area ? ` — ${o.area}` : ''}
          </div>
          <div>{o.address}</div>
        </div>
        <div style={{ ...box, textAlign: 'center' }}>
          <div style={{ fontSize: 9 }}>{collect > 0 ? t('orders.labelCollect') : ''}</div>
          <div style={{ fontSize: collect > 0 ? 20 : 13, fontWeight: 700 }}>{collect > 0 ? formatMoney(collect, locale) : t('orders.labelPaid')}</div>
        </div>
        <div style={{ textAlign: 'center', marginBottom: '2mm' }}>
          <Barcode value={o.number} />
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between' }}>
          <span>{t('orders.labelPieces', { n: pieces })}</span>
          {o.externalOrderId && <span dir="ltr">{o.externalOrderId}</span>}
        </div>
        {o.customerNotes && <div style={{ marginTop: '1mm', borderTop: '1px dashed #000', paddingTop: '1mm' }}>{o.customerNotes}</div>}
      </div>
    </PrintArea>
  );
}
