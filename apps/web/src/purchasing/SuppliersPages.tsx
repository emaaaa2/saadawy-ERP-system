import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Banknote, Pencil, Plus, Search } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import type { Page } from '@/catalog/types';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, Field, Input, Table, Td, Th, Tr } from '@/components/ui/primitives';
import type { Locale } from '@/i18n';
import { formatDate, formatMoney } from '@/lib/format';
import { cn } from '@/lib/utils';
import { PaymentDialog } from './PaymentDialog';
import { statusTone, useSuppliers, type Purchase, type Supplier } from './types';

const balanceClass = (b: string) => (Number(b) > 0 ? 'text-red-700' : Number(b) < 0 ? 'text-sage' : '');

export function SuppliersPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const navigate = useNavigate();
  const { can } = useAuth();
  const [q, setQ] = useState('');
  const [creating, setCreating] = useState(false);
  const list = useSuppliers(q);

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader
        title={t('suppliers.title')}
        subtitle={t('suppliers.subtitle')}
        actions={
          can('suppliers.manage') && (
            <Button onClick={() => setCreating(true)}>
              <Plus />
              {t('suppliers.new')}
            </Button>
          )
        }
      />
      <Card>
        <div className="flex items-center gap-2 border-b border-stone-200 p-3">
          <Search className="size-4 text-stone-400" />
          <Input className="max-w-sm border-0 shadow-none focus-visible:ring-0" placeholder={t('common.search')} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th>{t('suppliers.code')}</Th>
              <Th>{t('suppliers.name')}</Th>
              <Th>{t('suppliers.company')}</Th>
              <Th>{t('suppliers.phone')}</Th>
              <Th title={t('suppliers.balanceHint')}>{t('suppliers.balance')}</Th>
              <Th>{t('suppliers.overdue')}</Th>
            </Tr>
          </thead>
          <tbody>
            {list.data?.map((s) => (
              <Tr key={s.id} className="cursor-pointer" onClick={() => navigate(`/suppliers/${s.id}`)}>
                <Td className="tabular">{s.code}</Td>
                <Td className="font-medium">
                  {s.name} {s.status !== 'ACTIVE' && <Badge tone="muted">{t('suppliers.statusInactive')}</Badge>}
                </Td>
                <Td className="text-stone-600">{s.companyName ?? '—'}</Td>
                <Td dir="ltr" className="text-start tabular">{s.phone ? `0${s.phone.slice(2)}` : '—'}</Td>
                <Td className={cn('font-semibold tabular', balanceClass(s.balance))}>{formatMoney(s.balance, locale)}</Td>
                <Td>{Number(s.overdueAmount) > 0 ? <Badge tone="danger">{formatMoney(s.overdueAmount, locale)}</Badge> : '—'}</Td>
              </Tr>
            ))}
          </tbody>
        </Table>
        {list.data?.length === 0 && <p className="p-6 text-center text-sm text-stone-500">{t('common.none')}</p>}
      </Card>
      {creating && <SupplierDialog onClose={() => setCreating(false)} onSaved={(s) => navigate(`/suppliers/${s.id}`)} />}
    </div>
  );
}

function SupplierDialog({ supplier, onClose, onSaved }: { supplier?: Supplier; onClose: () => void; onSaved?: (s: Supplier) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [f, setF] = useState({
    name: supplier?.name ?? '',
    companyName: supplier?.companyName ?? '',
    phone: supplier?.phone ? `0${supplier.phone.slice(2)}` : '',
    email: supplier?.email ?? '',
    address: supplier?.address ?? '',
    paymentTermsDays: supplier?.paymentTermsDays?.toString() ?? '',
    notes: supplier?.notes ?? '',
    openingBalance: '0',
    active: supplier ? supplier.status === 'ACTIVE' : true,
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });

  const save = useMutation({
    mutationFn: () => {
      const body = {
        name: f.name,
        companyName: f.companyName || null,
        phone: f.phone || null,
        email: f.email || null,
        address: f.address || null,
        paymentTermsDays: f.paymentTermsDays ? Number(f.paymentTermsDays) : null,
        notes: f.notes || null,
      };
      return supplier
        ? api.patch<Supplier>(`/suppliers/${supplier.id}`, { ...body, status: f.active ? 'ACTIVE' : 'INACTIVE' })
        : api.post<Supplier>('/suppliers', { ...body, openingBalance: f.openingBalance || '0' });
    },
    onSuccess: (s) => {
      toast.success(t('common.saved'));
      void qc.invalidateQueries({ queryKey: ['suppliers'] });
      void qc.invalidateQueries({ queryKey: ['supplier', s.id] });
      onSaved?.(s);
      onClose();
    },
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{supplier ? t('suppliers.edit') : t('suppliers.new')}</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            setErrors({});
            save.mutate();
          }}
        >
          <Field label={t('suppliers.name')} error={errors.name}>
            <Input autoFocus value={f.name} onChange={set('name')} required />
          </Field>
          <Field label={t('suppliers.company')} error={errors.companyName}>
            <Input value={f.companyName} onChange={set('companyName')} />
          </Field>
          <Field label={t('suppliers.phone')} error={errors.phone}>
            <Input dir="ltr" value={f.phone} onChange={set('phone')} />
          </Field>
          <Field label={t('suppliers.email')} error={errors.email}>
            <Input dir="ltr" type="email" value={f.email} onChange={set('email')} />
          </Field>
          <div className="sm:col-span-2">
            <Field label={t('suppliers.address')}>
              <Input value={f.address} onChange={set('address')} />
            </Field>
          </div>
          <Field label={t('suppliers.terms')} error={errors.paymentTermsDays}>
            <Input type="number" min={0} dir="ltr" value={f.paymentTermsDays} onChange={set('paymentTermsDays')} />
          </Field>
          {supplier ? (
            <label className="flex items-center gap-2 self-end pb-2 text-sm">
              <input type="checkbox" className="size-4 accent-olive" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} />
              {t('suppliers.statusActive')}
            </label>
          ) : (
            <Field label={t('suppliers.openingBalance')} error={errors.openingBalance} hint={t('suppliers.openingHint')}>
              <Input dir="ltr" inputMode="decimal" value={f.openingBalance} onChange={set('openingBalance')} />
            </Field>
          )}
          <div className="sm:col-span-2">
            <Field label={t('suppliers.notes')}>
              <Input value={f.notes} onChange={set('notes')} />
            </Field>
          </div>
          <DialogFooter className="sm:col-span-2">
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

interface StatementLine {
  entryId: string;
  number: string;
  entryDate: string;
  refType: string;
  refId: string;
  memo: string | null;
  debit: string;
  credit: string;
  balance: string;
}

export function SupplierDetailPage() {
  const { id } = useParams();
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const navigate = useNavigate();
  const { can } = useAuth();
  const [tab, setTab] = useState<'statement' | 'invoices' | 'payments'>('statement');
  const [editing, setEditing] = useState(false);
  const [paying, setPaying] = useState(false);
  const [refunding, setRefunding] = useState(false);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');

  const supplier = useQuery({ queryKey: ['supplier', id], queryFn: ({ signal }) => api.get<Supplier>(`/suppliers/${id}`, signal) });
  const statement = useQuery({
    queryKey: ['supplier-statement', id, from, to],
    queryFn: ({ signal }) =>
      api.get<{ opening: string; closing: string; lines: StatementLine[] }>(`/suppliers/${id}/statement?${new URLSearchParams({ ...(from ? { from } : {}), ...(to ? { to } : {}) })}`, signal),
    enabled: tab === 'statement' && can('suppliers.manage'),
  });
  const invoices = useQuery({
    queryKey: ['purchases', 'supplier', id],
    queryFn: ({ signal }) => api.get<Page<Purchase>>(`/purchases?supplierId=${id}&pageSize=100`, signal),
    enabled: tab === 'invoices',
  });
  const payments = useQuery({
    queryKey: ['supplier-payments', id],
    queryFn: ({ signal }) =>
      api.get<{ id: string; number: string; kind: 'PAYMENT' | 'REFUND'; paidAt: string; amount: string; reference: string | null; account: { name: string }; purchase: { number: string } | null }[]>(
        `/suppliers/${id}/payments`,
        signal,
      ),
    enabled: tab === 'payments' && can('suppliers.manage'),
  });

  if (!supplier.data) return <p className="p-6 text-sm text-stone-500">{t('common.loading')}</p>;
  const s = supplier.data;
  const refLink = (l: StatementLine) => {
    const label = t(`suppliers.ref.${l.refType}` as never, { defaultValue: l.refType });
    return l.memo ? `${label} — ${l.memo}` : label;
  };

  return (
    <div className="mx-auto grid max-w-6xl gap-4">
      <PageHeader
        title={`${s.code} — ${s.name}`}
        subtitle={[s.companyName, s.phone ? `0${s.phone.slice(2)}` : null, s.paymentTermsDays ? `${t('suppliers.terms')}: ${s.paymentTermsDays}` : null].filter(Boolean).join(' · ')}
        actions={
          <div className="flex gap-2">
            {can('purchases.manage') && (
              <Button variant="outline" onClick={() => navigate(`/purchases/new?supplierId=${s.id}`)}>
                <Plus />
                {t('purchases.new')}
              </Button>
            )}
            {can('suppliers.manage') && (
              <>
                <Button variant="outline" onClick={() => setEditing(true)}>
                  <Pencil />
                  {t('common.edit')}
                </Button>
                <Button onClick={() => setPaying(true)}>
                  <Banknote />
                  {t('suppliers.pay')}
                </Button>
                {Number(s.balance) < 0 && (
                  <Button variant="outline" onClick={() => setRefunding(true)}>
                    <Banknote />
                    {t('suppliers.refund')}
                  </Button>
                )}
              </>
            )}
          </div>
        }
      />
      <div className="grid gap-3 sm:grid-cols-4">
        {[
          [t('suppliers.balance'), s.balance, balanceClass(s.balance)],
          [t('suppliers.purchasesTotal'), s.totals?.purchases, ''],
          [t('suppliers.returnsTotal'), s.totals?.returns, ''],
          [t('suppliers.paymentsTotal'), s.totals?.payments, ''],
        ].map(([k, v, cls]) => (
          <Card key={k}>
            <CardContent className="pt-5">
              <p className="text-xs text-stone-500">{k}</p>
              <p className={cn('mt-1 text-lg font-semibold tabular', cls)}>{formatMoney(v, locale)}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      <div className="flex gap-1 overflow-x-auto border-b border-stone-200">
        {(['statement', 'invoices', 'payments'] as const)
          .filter((k) => k === 'invoices' || can('suppliers.manage'))
          .map((k) => (
            <button
              key={k}
              onClick={() => setTab(k)}
              className={cn('-mb-px shrink-0 whitespace-nowrap border-b-2 px-4 py-2 text-sm', tab === k ? 'border-gold font-semibold' : 'border-transparent text-stone-500 hover:text-ink')}
            >
              {t(`suppliers.${k}`)}
            </button>
          ))}
      </div>

      {tab === 'statement' && statement.data && (
        <Card>
          <div className="flex flex-wrap items-end gap-3 border-b border-stone-200 p-3 text-sm">
            <Field label={t('suppliers.from')}>
              <Input type="date" dir="ltr" value={from} onChange={(e) => setFrom(e.target.value)} />
            </Field>
            <Field label={t('suppliers.to')}>
              <Input type="date" dir="ltr" value={to} onChange={(e) => setTo(e.target.value)} />
            </Field>
            <Button variant="outline" onClick={() => window.print()}>
              {t('labels.print')}
            </Button>
          </div>
          <Table>
            <thead>
              <Tr className="hover:bg-transparent">
                <Th>{t('catalog.date')}</Th>
                <Th>{t('inventory.number')}</Th>
                <Th>{t('suppliers.statement')}</Th>
                <Th>{t('suppliers.debit')}</Th>
                <Th>{t('suppliers.credit')}</Th>
                <Th>{t('suppliers.balance')}</Th>
              </Tr>
            </thead>
            <tbody>
              <Tr className="bg-tint/20">
                <Td colSpan={5} className="font-medium">
                  {t('suppliers.opening')}
                </Td>
                <Td className="font-semibold tabular">{formatMoney(statement.data.opening, locale)}</Td>
              </Tr>
              {statement.data.lines.map((l) => (
                <Tr key={l.entryId}>
                  <Td className="whitespace-nowrap">{formatDate(l.entryDate, locale)}</Td>
                  <Td dir="ltr" className="text-start text-xs text-stone-500">{l.number}</Td>
                  <Td>{refLink(l)}</Td>
                  <Td className="tabular">{Number(l.debit) ? formatMoney(l.debit, locale) : ''}</Td>
                  <Td className="tabular">{Number(l.credit) ? formatMoney(l.credit, locale) : ''}</Td>
                  <Td className={cn('font-semibold tabular', balanceClass(l.balance))}>{formatMoney(l.balance, locale)}</Td>
                </Tr>
              ))}
              <Tr className="bg-tint/20">
                <Td colSpan={5} className="font-medium">
                  {t('suppliers.closing')}
                </Td>
                <Td className={cn('font-semibold tabular', balanceClass(statement.data.closing))}>{formatMoney(statement.data.closing, locale)}</Td>
              </Tr>
            </tbody>
          </Table>
        </Card>
      )}

      {tab === 'invoices' && (
        <Card>
          <PurchasesTable rows={invoices.data?.items ?? []} />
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
                <Th>{t('purchases.number')}</Th>
                <Th>{t('purchases.reference')}</Th>
              </Tr>
            </thead>
            <tbody>
              {payments.data?.map((p) => (
                <Tr key={p.id}>
                  <Td dir="ltr" className="text-start tabular">{p.number}</Td>
                  <Td>{formatDate(p.paidAt, locale)}</Td>
                  <Td className={cn('font-semibold tabular', p.kind === 'REFUND' && 'text-sage')}>
                    {formatMoney(p.amount, locale)}
                    {p.kind === 'REFUND' && <span className="ms-1 text-xs font-normal">({t('suppliers.refundShort')})</span>}
                  </Td>
                  <Td>{p.account.name}</Td>
                  <Td dir="ltr" className="text-start text-xs">{p.purchase?.number ?? '—'}</Td>
                  <Td>{p.reference ?? '—'}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}

      {editing && <SupplierDialog supplier={s} onClose={() => setEditing(false)} />}
      {paying && (
        <PaymentDialog
          title={t('purchases.payTitle', { name: s.name })}
          path={`/suppliers/${s.id}/payments`}
          suggested={Number(s.balance) > 0 ? s.balance : undefined}
          onClose={() => setPaying(false)}
        />
      )}
      {refunding && (
        <PaymentDialog
          title={t('suppliers.refundTitle', { name: s.name })}
          hint={t('suppliers.refundHint', { amount: formatMoney(Math.abs(Number(s.balance)), locale) })}
          path={`/suppliers/${s.id}/refunds`}
          suggested={String(Math.abs(Number(s.balance)).toFixed(2))}
          successKey="suppliers.refund_ok"
          onClose={() => setRefunding(false)}
        />
      )}
    </div>
  );
}

export function PurchasesTable({ rows }: { rows: Purchase[] }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const navigate = useNavigate();
  const today = new Date().toISOString().slice(0, 10);
  return (
    <>
      <Table>
        <thead>
          <Tr className="hover:bg-transparent">
            <Th>{t('purchases.number')}</Th>
            <Th>{t('purchases.date')}</Th>
            <Th>{t('purchases.supplier')}</Th>
            <Th>{t('purchases.supplierInvoiceNo')}</Th>
            <Th>{t('purchases.grandTotal')}</Th>
            <Th>{t('purchases.paidTotal')}</Th>
            <Th>{t('purchases.remaining')}</Th>
            <Th>{t('purchases.dueDate')}</Th>
            <Th>{t('purchases.status')}</Th>
          </Tr>
        </thead>
        <tbody>
          {rows.map((p) => {
            const overdue = p.status !== 'CANCELLED' && Number(p.remaining) > 0 && p.dueDate && p.dueDate.slice(0, 10) < today;
            return (
              <Tr key={p.id} className="cursor-pointer" onClick={() => navigate(`/purchases/${p.id}`)}>
                <Td dir="ltr" className="text-start font-medium tabular">{p.number}</Td>
                <Td className="whitespace-nowrap">{formatDate(p.purchaseDate, locale)}</Td>
                <Td>
                  <Link to={`/suppliers/${p.supplier.id}`} onClick={(e) => e.stopPropagation()} className="hover:underline">
                    {p.supplier.name}
                  </Link>
                </Td>
                <Td dir="ltr" className="text-start text-stone-500">{p.supplierInvoiceNo ?? '—'}</Td>
                <Td className="tabular">{formatMoney(p.grandTotal, locale)}</Td>
                <Td className="tabular">{formatMoney(p.paidTotal, locale)}</Td>
                <Td className={cn('font-semibold tabular', Number(p.remaining) > 0 && p.status !== 'CANCELLED' ? 'text-red-700' : 'text-stone-500')}>
                  {p.status === 'CANCELLED' ? '—' : formatMoney(p.remaining, locale)}
                </Td>
                <Td className="whitespace-nowrap">{p.dueDate ? <Badge tone={overdue ? 'danger' : 'muted'}>{formatDate(p.dueDate, locale)}</Badge> : '—'}</Td>
                <Td>
                  <Badge tone={statusTone[p.status]}>{t(`purchases.${p.status}`)}</Badge>
                </Td>
              </Tr>
            );
          })}
        </tbody>
      </Table>
      {rows.length === 0 && <p className="p-6 text-center text-sm text-stone-500">{t('common.none')}</p>}
    </>
  );
}
