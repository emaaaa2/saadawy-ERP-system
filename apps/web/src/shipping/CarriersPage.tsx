import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { HandCoins, Pencil, Plus, Power } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, Checkbox, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { ListState } from '@/components/ui/states';
import type { Locale } from '@/i18n';
import { EGYPT_GOVERNORATES } from '@/i18n.shipping';
import { formatDate, formatMoney } from '@/lib/format';
import { cn } from '@/lib/utils';
import { collectionTone, orderStatusTone, useCarriers, useZones, type Carrier, type CollectionStatus, type OrderStatus } from './types';

export function CarriersPage() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<'companies' | 'zones' | 'settlements'>('companies');
  return (
    <div className="mx-auto grid max-w-7xl gap-4">
      <PageHeader title={t('carriers.title')} subtitle={t('carriers.subtitle')} />
      <div className="flex gap-1 overflow-x-auto border-b border-stone-200">
        {(['companies', 'zones', 'settlements'] as const).map((k) => (
          <button key={k} onClick={() => setTab(k)} className={cn('-mb-px shrink-0 whitespace-nowrap border-b-2 px-4 py-2 text-sm', tab === k ? 'border-gold font-semibold' : 'border-transparent text-stone-500 hover:text-ink')}>
            {t(`carriers.${k}`)}
          </button>
        ))}
      </div>
      {tab === 'companies' && <CompaniesTab />}
      {tab === 'zones' && <ZonesTab />}
      {tab === 'settlements' && <SettlementsTab />}
    </div>
  );
}

function CompaniesTab() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const { can } = useAuth();
  const qc = useQueryClient();
  const carriers = useCarriers();
  const [editing, setEditing] = useState<Carrier | 'new' | null>(null);
  const [settling, setSettling] = useState<Carrier | null>(null);
  const toggle = useMutation({
    mutationFn: (c: Carrier) => api.patch(`/shipping/companies/${c.id}`, { status: c.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['carriers'] }),
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Card>
      <div className="flex justify-end border-b border-stone-200 p-3">
        <Button size="sm" variant="outline" onClick={() => setEditing('new')}>
          <Plus />
          {t('carriers.newCompany')}
        </Button>
      </div>
      <Table>
        <thead>
          <Tr className="hover:bg-transparent">
            <Th>{t('carriers.name')}</Th>
            <Th>{t('carriers.phone')}</Th>
            <Th>{t('carriers.inTransit')}</Th>
            <Th>{t('carriers.pendingCount')}</Th>
            <Th>{t('carriers.pendingCod')}</Th>
            <Th />
          </Tr>
        </thead>
        <tbody>
          {carriers.data?.map((c) => (
            <Tr key={c.id} className={c.status !== 'ACTIVE' ? 'opacity-50' : ''}>
              <Td className="font-medium">
                {c.name} {c.status !== 'ACTIVE' && <Badge tone="muted">{t('carriers.inactive')}</Badge>}
              </Td>
              <Td dir="ltr" className="whitespace-nowrap text-start tabular">
                {c.phone ?? '—'}
              </Td>
              <Td className="tabular">{c.inTransit}</Td>
              <Td className="tabular">{c.pendingCount}</Td>
              <Td className="text-lg font-semibold tabular">{formatMoney(c.pendingCod, locale)}</Td>
              <Td>
                <div className="flex justify-end gap-1">
                  {can('finance.accounts.manage') && (
                    <Button size="sm" onClick={() => setSettling(c)}>
                      <HandCoins />
                      {t('carriers.newSettlement')}
                    </Button>
                  )}
                  <Button size="icon" variant="ghost" aria-label={t('common.edit')} title={t('common.edit')} onClick={() => setEditing(c)}>
                    <Pencil />
                  </Button>
                  <Button size="icon" variant="ghost" aria-label={c.status === 'ACTIVE' ? t('customers.deactivate') : t('customers.activate')} title={c.status === 'ACTIVE' ? t('customers.deactivate') : t('customers.activate')} onClick={() => toggle.mutate(c)}>
                    <Power className={c.status === 'ACTIVE' ? 'text-red-700' : 'text-sage'} />
                  </Button>
                </div>
              </Td>
            </Tr>
          ))}
        </tbody>
      </Table>
      <ListState
        query={carriers}
        empty={carriers.data?.length === 0}
        emptyAction={
          <Button onClick={() => setEditing('new')}>
            <Plus />
            {t('carriers.newCompany')}
          </Button>
        }
      />
      {editing && <CompanyDialog company={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} />}
      {settling && <SettlementDialog company={settling} onClose={() => setSettling(null)} />}
    </Card>
  );
}

function CompanyDialog({ company, onClose }: { company?: Carrier; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [f, setF] = useState({ name: company?.name ?? '', phone: company?.phone ?? '' });
  const save = useMutation({
    mutationFn: () => (company ? api.patch(`/shipping/companies/${company.id}`, f) : api.post('/shipping/companies', f)),
    onSuccess: () => {
      toast.success(t('common.saved'));
      void qc.invalidateQueries({ queryKey: ['carriers'] });
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{company ? company.name : t('carriers.newCompany')}</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Field label={t('carriers.name')}>
            <Input autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required />
          </Field>
          <Field label={t('carriers.phone')}>
            <Input dir="ltr" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} />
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

function ZonesTab() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const { can } = useAuth();
  const zones = useZones();
  const [editing, setEditing] = useState<string | null>(null);
  const byGov = new Map((zones.data ?? []).map((z) => [z.governorate, z]));
  return (
    <Card>
      <Table>
        <thead>
          <Tr className="hover:bg-transparent">
            <Th>{t('carriers.governorate')}</Th>
            <Th>{t('carriers.customerFee')}</Th>
            <Th>{t('carriers.carrierCost')}</Th>
            <Th />
          </Tr>
        </thead>
        <tbody>
          {EGYPT_GOVERNORATES.map((g) => {
            const z = byGov.get(g);
            return (
              <Tr key={g}>
                <Td className="font-medium">{g}</Td>
                <Td className="tabular">{z?.customerFee ? formatMoney(z.customerFee, locale) : <span className="text-stone-400">{t('carriers.notSet')}</span>}</Td>
                <Td className="tabular">{z?.carrierCost ? formatMoney(z.carrierCost, locale) : ''}</Td>
                <Td className="text-end">
                  {can('settings.manage') && (
                    <Button size="icon" variant="ghost" aria-label={`${t('common.edit')} ${g}`} title={t('common.edit')} onClick={() => setEditing(g)}>
                      <Pencil />
                    </Button>
                  )}
                </Td>
              </Tr>
            );
          })}
        </tbody>
      </Table>
      {editing && <ZoneDialog governorate={editing} current={byGov.get(editing)} onClose={() => setEditing(null)} />}
    </Card>
  );
}

function ZoneDialog({ governorate, current, onClose }: { governorate: string; current?: { customerFee: string | null; carrierCost: string | null }; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [f, setF] = useState({ customerFee: current?.customerFee ? Number(current.customerFee).toString() : '', carrierCost: current?.carrierCost ? Number(current.carrierCost).toString() : '' });
  const save = useMutation({
    mutationFn: () => api.put('/shipping/zones', { governorate, ...f }),
    onSuccess: () => {
      toast.success(t('common.saved'));
      void qc.invalidateQueries({ queryKey: ['shipping-zones'] });
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{governorate}</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Field label={t('carriers.customerFee')}>
            <Input dir="ltr" inputMode="decimal" autoFocus value={f.customerFee} onChange={(e) => setF({ ...f, customerFee: e.target.value })} required />
          </Field>
          <Field label={t('carriers.carrierCost')}>
            <Input dir="ltr" inputMode="decimal" value={f.carrierCost} onChange={(e) => setF({ ...f, carrierCost: e.target.value })} required />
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

interface PendingOrder {
  id: string;
  number: string;
  status: OrderStatus;
  customerName: string;
  governorate: string;
  codDue: string;
  shippingCost: string | null;
  collectionStatus: CollectionStatus;
  deliveredAt: string | null;
  trackingNumber: string | null;
}

function SettlementDialog({ company, onClose }: { company: Carrier; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const pending = useQuery({ queryKey: ['settlement-pending', company.id], queryFn: ({ signal }) => api.get<PendingOrder[]>(`/shipping/settlements/pending?companyId=${company.id}`, signal) });
  const accounts = useQuery({ queryKey: ['financial-accounts'], queryFn: ({ signal }) => api.get<{ id: string; name: string; isDefault: boolean }[]>('/financial-accounts', signal) });
  const [picked, setPicked] = useState<Record<string, { on: boolean; fee: string }>>({});
  const [date, setDate] = useState(new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' }));
  const [accountId, setAccountId] = useState('');
  const account = accountId || accounts.data?.[0]?.id || '';
  const rows = (pending.data ?? []).map((o) => ({ o, s: picked[o.id] ?? { on: true, fee: o.shippingCost ? Number(o.shippingCost).toString() : '' } }));
  const chosen = rows.filter((r) => r.s.on);
  const collected = chosen.reduce((a, r) => a + Number(r.o.codDue), 0);
  const fees = chosen.reduce((a, r) => a + Number(r.s.fee || 0), 0);
  const save = useMutation({
    mutationFn: () =>
      api.post<{ number: string }>('/shipping/settlements', {
        companyId: company.id,
        settlementDate: date,
        accountId: account,
        lines: chosen.map((r) => ({ orderId: r.o.id, collected: r.o.codDue, fee: r.s.fee || '0' })),
      }),
    onSuccess: (r) => {
      toast.success(t('carriers.settled', { number: r.number }));
      for (const k of ['carriers', 'settlements', 'orders', 'order', 'treasury-accounts', 'financial-accounts']) void qc.invalidateQueries({ queryKey: [k] });
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>{t('carriers.settlementOf', { name: company.name })}</DialogTitle>
          <DialogDescription>{t('carriers.settleHint')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap gap-3">
          <Field label={t('carriers.date')}>
            <Input type="date" dir="ltr" value={date} onChange={(e) => setDate(e.target.value)} />
          </Field>
          <Field label={t('carriers.account')}>
            <Select value={account} onChange={(e) => setAccountId(e.target.value)}>
              {accounts.data?.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <div className="max-h-[50vh] overflow-y-auto">
          <Table>
            <thead>
              <Tr className="hover:bg-transparent">
                <Th className="w-8" />
                <Th>{t('orders.number')}</Th>
                <Th>{t('orders.customer')}</Th>
                <Th>{t('orders.status')}</Th>
                <Th>{t('carriers.collected')}</Th>
                <Th className="w-28">{t('carriers.fee')}</Th>
              </Tr>
            </thead>
            <tbody>
              {rows.map(({ o, s }) => (
                <Tr key={o.id} className="hover:bg-transparent">
                  <Td>
                    <Checkbox aria-label={o.number} checked={s.on} onChange={(e) => setPicked({ ...picked, [o.id]: { ...s, on: e.target.checked } })} />
                  </Td>
                  <Td dir="ltr" className="whitespace-nowrap text-start tabular">
                    <Link className="text-gold hover:underline" to={`/orders/${o.id}`} target="_blank">
                      {o.number}
                    </Link>
                    {o.trackingNumber && <div className="text-xs text-stone-500">{o.trackingNumber}</div>}
                  </Td>
                  <Td>
                    {o.customerName}
                    <div className="text-xs text-stone-500">{o.governorate}</div>
                  </Td>
                  <Td>
                    <Badge tone={orderStatusTone[o.status]}>{t(`orders.STATUS.${o.status}`)}</Badge>{' '}
                    <Badge tone={collectionTone[o.collectionStatus]}>{t(`orders.COLLECTION.${o.collectionStatus}`)}</Badge>
                  </Td>
                  <Td className="font-semibold tabular">{formatMoney(o.codDue, locale)}</Td>
                  <Td>
                    <Input dir="ltr" inputMode="decimal" value={s.fee} onChange={(e) => setPicked({ ...picked, [o.id]: { ...s, fee: e.target.value } })} />
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
          <ListState query={pending} empty={pending.data?.length === 0} emptyHint={t('carriers.noPending')} />
        </div>
        {chosen.length > 0 && (
          <div className="rounded-md bg-champagne/40 p-3 text-sm dark:bg-gold/10">
            <div className="font-medium">
              {t('ux.settleSummary', { net: formatMoney(collected - fees, locale), account: accounts.data?.find((a) => a.id === account)?.name ?? '', count: chosen.length })}
            </div>
            <div className="text-stone-600">{t('ux.irreversible')}</div>
          </div>
        )}
        <div className="flex flex-wrap justify-end gap-6 text-sm">
          <span>
            {t('carriers.collected')}: <b className="tabular">{formatMoney(collected, locale)}</b>
          </span>
          <span className="text-red-700">
            {t('carriers.fee')}: <b className="tabular">{formatMoney(fees, locale)}</b>
          </span>
          <span className="text-base">
            {t('carriers.net')}: <b className="tabular">{formatMoney(collected - fees, locale)}</b>
          </span>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button disabled={save.isPending || chosen.length === 0 || !account} onClick={() => save.mutate()}>
            {t('carriers.settle')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface SettlementRow {
  id: string;
  number: string;
  settlementDate: string;
  grossCollected: string;
  fees: string;
  netReceived: string;
  accountName: string | null;
  company: { name: string };
  _count: { lines: number };
}

function SettlementsTab() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const list = useQuery({ queryKey: ['settlements'], queryFn: ({ signal }) => api.get<SettlementRow[]>('/shipping/settlements', signal) });
  return (
    <Card>
      <Table>
        <thead>
          <Tr className="hover:bg-transparent">
            <Th>{t('carriers.number')}</Th>
            <Th>{t('carriers.date')}</Th>
            <Th>{t('carriers.name')}</Th>
            <Th>{t('carriers.orders')}</Th>
            <Th>{t('carriers.collected')}</Th>
            <Th>{t('carriers.fee')}</Th>
            <Th>{t('carriers.net')}</Th>
            <Th>{t('carriers.account')}</Th>
          </Tr>
        </thead>
        <tbody>
          {list.data?.map((s) => (
            <Tr key={s.id}>
              <Td dir="ltr" className="whitespace-nowrap text-start font-medium tabular">{s.number}</Td>
              <Td className="tabular">{formatDate(s.settlementDate, locale)}</Td>
              <Td>{s.company.name}</Td>
              <Td className="tabular">{s._count.lines}</Td>
              <Td className="tabular">{formatMoney(s.grossCollected, locale)}</Td>
              <Td className="tabular text-red-700">{formatMoney(s.fees, locale)}</Td>
              <Td className="font-semibold tabular">{formatMoney(s.netReceived, locale)}</Td>
              <Td>{s.accountName}</Td>
            </Tr>
          ))}
        </tbody>
      </Table>
      <ListState query={list} empty={list.data?.length === 0} />
    </Card>
  );
}
