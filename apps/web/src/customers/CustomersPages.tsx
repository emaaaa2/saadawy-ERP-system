import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, Star, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast } from '@/auth/auth';
import type { Page } from '@/catalog/types';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, CardHeader, CardTitle, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { LinkRow, ListState } from '@/components/ui/states';
import { formatDateTime, type Locale } from '@/i18n';
import { EGYPT_GOVERNORATES } from '@/i18n.shipping';
import { formatDate, formatMoney } from '@/lib/format';
import { orderStatusTone } from '@/shipping/types';

export interface Customer {
  id: string;
  code: number;
  name: string;
  phone: string | null;
  phone2: string | null;
  email: string | null;
  notes: string | null;
  loyaltyPoints: number;
  status: 'ACTIVE' | 'INACTIVE';
  addresses: Address[];
  _count?: { salesInvoices: number; orders: number };
}
export interface Address {
  id: string;
  label: string | null;
  governorate: string;
  area: string | null;
  address: string;
  isDefault: boolean;
}
interface CustomerDetail extends Customer {
  invoices: { id: string; number: string; postedAt: string; channel: string; status: string; grandTotal: string; returnedTotal: string }[];
  orders: { id: string; number: string; createdAt: string; status: string; collectionStatus: string; grandTotal: string; source: string }[];
  stats: { invoiceCount: number; totalSpent: string; lastPurchaseAt: string | null; orderCount: number };
}

/** Local display of the normalised phone: 201012345678 → 01012345678. */
export const displayPhone = (p: string | null | undefined) => (p ? (p.startsWith('20') ? `0${p.slice(2)}` : p) : '—');

export function CustomersPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    const h = setTimeout(() => setDebounced(q.trim()), 250);
    return () => clearTimeout(h);
  }, [q]);
  const list = useQuery({
    queryKey: ['customers', debounced],
    queryFn: ({ signal }) => api.get<Page<Customer>>(`/customers?pageSize=100${debounced ? `&q=${encodeURIComponent(debounced)}` : ''}`, signal),
  });
  return (
    <div className="mx-auto grid max-w-7xl gap-4">
      <PageHeader
        title={t('customers.title')}
        subtitle={t('customers.subtitle')}
        actions={
          <Button onClick={() => setCreating(true)}>
            <Plus />
            {t('customers.new')}
          </Button>
        }
      />
      <Card>
        <div className="border-b border-stone-200 p-3">
          <Input className="max-w-sm" autoFocus placeholder={t('customers.search')} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th>{t('customers.code')}</Th>
              <Th>{t('customers.name')}</Th>
              <Th>{t('customers.phone')}</Th>
              <Th>{t('customers.governorate')}</Th>
              <Th>{t('customers.invoices')}</Th>
              <Th>{t('customers.orders')}</Th>
            </Tr>
          </thead>
          <tbody>
            {list.data?.items.map((c) => (
              <LinkRow key={c.id} label={c.name} onOpen={() => navigate(`/customers/${c.id}`)}>
                <Td className="tabular text-stone-500">{c.code}</Td>
                <Td className="font-medium">
                  {c.name} {c.status !== 'ACTIVE' && <Badge tone="muted">{t('customers.inactive')}</Badge>}
                </Td>
                <Td dir="ltr" className="whitespace-nowrap text-start tabular">
                  {displayPhone(c.phone)}
                </Td>
                <Td>{c.addresses[0]?.governorate ?? '—'}</Td>
                <Td className="tabular">{c._count?.salesInvoices ?? 0}</Td>
                <Td className="tabular">{c._count?.orders ?? 0}</Td>
              </LinkRow>
            ))}
          </tbody>
        </Table>
        <ListState
          query={list}
          empty={list.data?.items.length === 0}
          emptyAction={
            !debounced ? (
              <Button onClick={() => setCreating(true)}>
                <Plus />
                {t('customers.new')}
              </Button>
            ) : undefined
          }
        />
      </Card>
      {creating && <CustomerDialog onClose={() => setCreating(false)} onSaved={(c) => navigate(`/customers/${c.id}`)} />}
    </div>
  );
}

export function CustomerDialog({ customer, onClose, onSaved }: { customer?: Customer; onClose: () => void; onSaved?: (c: Customer) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [f, setF] = useState({ name: customer?.name ?? '', phone: displayPhone(customer?.phone).replace('—', ''), phone2: customer?.phone2 ? displayPhone(customer.phone2) : '', email: customer?.email ?? '', notes: customer?.notes ?? '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: () => (customer ? api.patch<Customer>(`/customers/${customer.id}`, f) : api.post<Customer>('/customers', f)),
    onSuccess: (c) => {
      toast.success(t('common.saved'));
      void qc.invalidateQueries({ queryKey: ['customers'] });
      void qc.invalidateQueries({ queryKey: ['customer'] });
      onSaved?.(c);
      onClose();
    },
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{customer ? t('customers.edit') : t('customers.new')}</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            setErrors({});
            save.mutate();
          }}
        >
          <Field label={t('customers.name')} error={errors.name}>
            <Input autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label={t('customers.phone')} error={errors.phone}>
              <Input dir="ltr" inputMode="tel" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} required />
            </Field>
            <Field label={t('customers.phone2')} error={errors.phone2}>
              <Input dir="ltr" inputMode="tel" value={f.phone2} onChange={(e) => setF({ ...f, phone2: e.target.value })} />
            </Field>
          </div>
          <Field label={t('customers.email')} error={errors.email}>
            <Input dir="ltr" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
          </Field>
          <Field label={t('customers.notes')}>
            <Input value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />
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

export function AddressDialog({ customerId, address, onClose }: { customerId: string; address?: Address; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [f, setF] = useState({ label: address?.label ?? '', governorate: address?.governorate ?? 'القاهرة', area: address?.area ?? '', address: address?.address ?? '', isDefault: address?.isDefault ?? false });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: () => (address ? api.patch(`/customer-addresses/${address.id}`, f) : api.post(`/customers/${customerId}/addresses`, f)),
    onSuccess: () => {
      toast.success(t('common.saved'));
      void qc.invalidateQueries({ queryKey: ['customer', customerId] });
      onClose();
    },
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('customers.addAddress')}</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            setErrors({});
            save.mutate();
          }}
        >
          <div className="grid grid-cols-2 gap-3">
            <Field label={t('customers.governorate')} error={errors.governorate}>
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
            <Input autoFocus value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} required />
          </Field>
          <Field label={t('customers.label')}>
            <Input value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} />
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

export function CustomerDetailPage() {
  const { id = '' } = useParams();
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['customer', id], queryFn: ({ signal }) => api.get<CustomerDetail>(`/customers/${id}`, signal) });
  const [editing, setEditing] = useState(false);
  const [addr, setAddr] = useState<{ address?: Address } | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: ['customer', id] });
  const addrAction = useMutation({
    mutationFn: ({ a, kind }: { a: Address; kind: 'default' | 'delete' }) => (kind === 'default' ? api.patch(`/customer-addresses/${a.id}`, { isDefault: true }) : api.delete(`/customer-addresses/${a.id}`)),
    onSuccess: refresh,
    onError: (e) => errorToast(e, t('common.error')),
  });
  const toggle = useMutation({
    mutationFn: () => api.patch(`/customers/${id}`, { status: q.data?.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE' }),
    onSuccess: refresh,
    onError: (e) => errorToast(e, t('common.error')),
  });
  const c = q.data;
  if (!c) return <ListState query={q} empty={false} />;
  return (
    <div className="mx-auto grid max-w-7xl gap-4">
      <PageHeader
        title={`${c.name}`}
        subtitle={`${t('customers.code')} ${c.code} · ${displayPhone(c.phone)}${c.phone2 ? ` · ${displayPhone(c.phone2)}` : ''}`}
        actions={
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => toggle.mutate()}>
              {c.status === 'ACTIVE' ? t('customers.deactivate') : t('customers.activate')}
            </Button>
            <Button variant="outline" onClick={() => setEditing(true)}>
              <Pencil />
              {t('customers.edit')}
            </Button>
          </div>
        }
      />
      <div className="grid gap-3 sm:grid-cols-4">
        {[
          [t('customers.totalSpent'), formatMoney(c.stats.totalSpent, locale)],
          [t('customers.invoiceCount'), String(c.stats.invoiceCount)],
          [t('customers.orders'), String(c.stats.orderCount)],
          [t('customers.lastPurchase'), c.stats.lastPurchaseAt ? formatDate(c.stats.lastPurchaseAt, locale) : '—'],
        ].map(([label, value]) => (
          <Card key={label}>
            <CardContent className="pt-5">
              <div className="text-xs text-stone-500">{label}</div>
              <div className="mt-1 text-xl font-bold tabular">{value}</div>
            </CardContent>
          </Card>
        ))}
      </div>
      <Card>
        <CardHeader className="flex flex-row items-center justify-between">
          <CardTitle>{t('customers.addresses')}</CardTitle>
          <Button size="sm" variant="outline" onClick={() => setAddr({})}>
            <Plus />
            {t('customers.addAddress')}
          </Button>
        </CardHeader>
        <CardContent className="grid gap-2">
          {c.addresses.map((a) => (
            <div key={a.id} className="flex items-center justify-between rounded-md border border-stone-200 p-3 text-sm">
              <div>
                {a.isDefault && <Badge tone="success">{t('customers.default')}</Badge>} {a.label && <b>{a.label} — </b>}
                {a.governorate}
                {a.area ? `، ${a.area}` : ''} — {a.address}
              </div>
              <div className="flex gap-1">
                {!a.isDefault && (
                  <Button size="icon" variant="ghost" aria-label={t('customers.makeDefault')} title={t('customers.makeDefault')} onClick={() => addrAction.mutate({ a, kind: 'default' })}>
                    <Star />
                  </Button>
                )}
                <Button size="icon" variant="ghost" aria-label={t('common.edit')} title={t('common.edit')} onClick={() => setAddr({ address: a })}>
                  <Pencil />
                </Button>
                <Button size="icon" variant="ghost" aria-label={t('common.delete')} title={t('common.delete')} onClick={() => addrAction.mutate({ a, kind: 'delete' })}>
                  <Trash2 className="text-red-700" />
                </Button>
              </div>
            </div>
          ))}
          {c.addresses.length === 0 && <p className="text-sm text-stone-500">{t('common.none')}</p>}
        </CardContent>
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>{t('customers.invoices')}</CardTitle>
          </CardHeader>
          <Table>
            <tbody>
              {c.invoices.map((i) => (
                <Tr key={i.id}>
                  <Td dir="ltr" className="whitespace-nowrap text-start tabular">
                    <Link className="text-gold hover:underline" to={`/invoices/${i.id}`}>
                      {i.number}
                    </Link>
                  </Td>
                  <Td className="tabular">{formatDateTime(i.postedAt, locale)}</Td>
                  <Td>{i.channel === 'SHIPPING' ? <Badge>{t('nav.shipping')}</Badge> : null}</Td>
                  <Td className="font-semibold tabular">{formatMoney(i.grandTotal, locale)}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
          {c.invoices.length === 0 && <p className="p-4 text-center text-sm text-stone-500">{t('common.none')}</p>}
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>{t('customers.orders')}</CardTitle>
          </CardHeader>
          <Table>
            <tbody>
              {c.orders.map((o) => (
                <Tr key={o.id}>
                  <Td dir="ltr" className="whitespace-nowrap text-start tabular">
                    <Link className="text-gold hover:underline" to={`/orders/${o.id}`}>
                      {o.number}
                    </Link>
                  </Td>
                  <Td className="tabular">{formatDate(o.createdAt, locale)}</Td>
                  <Td>
                    <Badge tone={orderStatusTone[o.status as keyof typeof orderStatusTone] ?? 'default'}>{t(`orders.STATUS.${o.status}` as never)}</Badge>
                  </Td>
                  <Td className="font-semibold tabular">{formatMoney(o.grandTotal, locale)}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
          {c.orders.length === 0 && <p className="p-4 text-center text-sm text-stone-500">{t('common.none')}</p>}
        </Card>
      </div>
      {editing && <CustomerDialog customer={c} onClose={() => setEditing(false)} />}
      {addr && <AddressDialog customerId={c.id} address={addr.address} onClose={() => setAddr(null)} />}
    </div>
  );
}
