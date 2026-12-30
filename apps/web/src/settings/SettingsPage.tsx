import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, ExternalLink, RefreshCw, Save } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast, ME_KEY, useAuth } from '@/auth/auth';
import { PageHeader, StatusDot, useHealth } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { ConfirmDialog, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle, Checkbox, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { ListState } from '@/components/ui/states';
import { RulesDialog } from '@/hr/PayrollPages';
import type { Device, ReceiptSettings } from '@/pos/types';
import { ReceiptLayoutEditor, ReceiptPreview, type LockedParts } from './ReceiptLayout';
import { formatMoney } from '@/lib/format';
import type { Locale } from '@/i18n';
import { cn } from '@/lib/utils';

interface Company {
  nameAr: string;
  nameEn: string | null;
  phone: string;
  address: string;
  taxNumber: string;
  commercialRegister: string;
  website: string;
}
interface Branch {
  id: string;
  code: string;
  nameAr: string;
  nameEn: string | null;
  address: string | null;
  phone: string | null;
  status: string;
}
interface Values {
  'general.company': Company;
  'pos.rules': { autoPrintReceipt: boolean; returnWindowDays: number };
  'shipping.rules': { freeShippingFrom: number };
  'system.security': { loginMaxAttempts: number; loginLockMinutes: number; sessionTtlHours: number };
  'product.expiryWarningDays': number;
  'product.websiteReserveQty': number;
  'printing.receipt': ReceiptSettings;
}
type Key = keyof Values;
interface ReceiptOptions {
  defaults: ReceiptSettings;
  locked: LockedParts;
}

const TABS = ['general', 'pos', 'products', 'printing', 'hr', 'shipping', 'system'] as const;
type Tab = (typeof TABS)[number];

const useAllSettings = () => useQuery({ queryKey: ['settings', 'all'], queryFn: ({ signal }) => api.get<{ values: Values; branches: Branch[]; receipt: ReceiptOptions }>('/settings', signal) });

/** One editable setting: local draft, save → PUT, every cached reader refreshed. */
function useDraft<K extends Key>(key: K, saved: Values[K] | undefined) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [draft, setDraft] = useState<Values[K] | null>(null);
  const value = (draft ?? saved) as Values[K];
  const save = useMutation({
    mutationFn: () => api.put(`/settings/${key}`, { value }),
    onSuccess: () => {
      toast.success(t('settings.saved'));
      setDraft(null);
      void qc.invalidateQueries({ queryKey: ['settings'] });
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return { value, dirty: draft !== null, set: (v: Values[K]) => setDraft(v), save };
}

function Section({ title, hint, children, footer }: { title: string; hint?: string; children: ReactNode; footer?: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
        {hint && <CardDescription>{hint}</CardDescription>}
      </CardHeader>
      <CardContent className="grid gap-4">
        {children}
        {footer}
      </CardContent>
    </Card>
  );
}

function SaveBar({ dirty, pending, onSave }: { dirty: boolean; pending: boolean; onSave: () => void }) {
  const { t } = useTranslation();
  const { can } = useAuth();
  if (!can('settings.manage')) return <p className="text-sm text-stone-500">{t('settings.readOnly')}</p>;
  return (
    <div className="flex items-center justify-end gap-3 border-t border-stone-200 pt-4">
      {dirty && <span className="text-sm text-amber-700 dark:text-champagne">{t('settings.unsaved')}</span>}
      <Button onClick={onSave} disabled={!dirty || pending}>
        <Save />
        {t('common.save')}
      </Button>
    </div>
  );
}

const num = (v: string) => (v === '' ? 0 : Number(v));

export function SettingsPage() {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const tab = (TABS as readonly string[]).includes(params.get('tab') ?? '') ? (params.get('tab') as Tab) : 'general';
  const all = useAllSettings();
  return (
    <div className="mx-auto grid max-w-5xl grid-cols-[minmax(0,1fr)] gap-4">
      <PageHeader title={t('settings.title')} subtitle={t('settings.subtitle')} />
      <div className="flex overflow-x-auto overflow-y-hidden border-b border-stone-200" role="tablist">
        {TABS.map((k) => (
          <button
            key={k}
            role="tab"
            aria-selected={tab === k}
            onClick={() => setParams({ tab: k }, { replace: true })}
            className={cn('-mb-px shrink-0 border-b-2 px-4 py-2 text-sm', tab === k ? 'border-gold font-semibold' : 'border-transparent text-stone-500 hover:text-ink')}
          >
            {t(`settings.tabs.${k}`)}
          </button>
        ))}
      </div>
      <ListState query={all} empty={false}>
        {all.data && (
          <div className="grid gap-4" key={tab}>
            {tab === 'general' && <GeneralTab values={all.data.values} branches={all.data.branches} />}
            {tab === 'pos' && <PosTab values={all.data.values} />}
            {tab === 'products' && <ProductsTab values={all.data.values} />}
            {tab === 'printing' && <PrintingTab values={all.data.values} branches={all.data.branches} receipt={all.data.receipt} />}
            {tab === 'hr' && <HrTab />}
            {tab === 'shipping' && <ShippingTab values={all.data.values} />}
            {tab === 'system' && <SystemTab values={all.data.values} />}
          </div>
        )}
      </ListState>
    </div>
  );
}

function GeneralTab({ values, branches }: { values: Values; branches: Branch[] }) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const c = useDraft('general.company', values['general.company']);
  const [editing, setEditing] = useState<Branch | null>(null);
  const set = (patch: Partial<Company>) => c.set({ ...c.value, ...patch });
  const fields: [keyof Company, string, 'ltr' | undefined][] = [
    ['nameAr', 'settings.nameAr', undefined],
    ['nameEn', 'settings.nameEn', 'ltr'],
    ['phone', 'settings.phone', 'ltr'],
    ['website', 'settings.website', 'ltr'],
    ['taxNumber', 'settings.taxNumber', 'ltr'],
    ['commercialRegister', 'settings.commercialRegister', 'ltr'],
  ];
  return (
    <>
      <Section title={t('settings.company')} hint={t('settings.companyHint')} footer={<SaveBar dirty={c.dirty} pending={c.save.isPending} onSave={() => c.save.mutate()} />}>
        <fieldset disabled={!can('settings.manage')} className="grid gap-4 sm:grid-cols-2">
          {fields.map(([k, label, dir]) => (
            <Field key={k} label={t(label)}>
              <Input dir={dir} value={c.value[k] ?? ''} onChange={(e) => set({ [k]: e.target.value })} />
            </Field>
          ))}
          <div className="sm:col-span-2">
            <Field label={t('settings.address')}>
              <Input value={c.value.address} onChange={(e) => set({ address: e.target.value })} />
            </Field>
          </div>
        </fieldset>
      </Section>
      <Section title={t('settings.branches')} hint={t('settings.branchesHint')}>
        <Table>
          <thead>
            <Tr>
              <Th>{t('settings.code')}</Th>
              <Th>{t('settings.nameAr')}</Th>
              <Th>{t('settings.address')}</Th>
              <Th>{t('settings.phone')}</Th>
              <Th />
            </Tr>
          </thead>
          <tbody>
            {branches.map((b) => (
              <Tr key={b.id}>
                <Td className="tabular-nums" dir="ltr">
                  {b.code}
                </Td>
                <Td className="font-medium">{b.nameAr}</Td>
                <Td>{b.address ?? '—'}</Td>
                <Td dir="ltr" className="text-start">
                  {b.phone ?? '—'}
                </Td>
                <Td className="text-end">
                  {can('settings.manage') && (
                    <Button size="sm" variant="outline" onClick={() => setEditing(b)}>
                      {t('settings.editBranch')}
                    </Button>
                  )}
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </Section>
      {editing && <BranchDialog branch={editing} onClose={() => setEditing(null)} />}
    </>
  );
}

function BranchDialog({ branch, onClose }: { branch: Branch; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [v, setV] = useState({ nameAr: branch.nameAr, nameEn: branch.nameEn ?? '', address: branch.address ?? '', phone: branch.phone ?? '' });
  const save = useMutation({
    mutationFn: () => api.patch(`/settings/branches/${branch.id}`, v),
    onSuccess: () => {
      toast.success(t('settings.branchSaved'));
      void qc.invalidateQueries({ queryKey: ['settings'] });
      void qc.invalidateQueries({ queryKey: ME_KEY });
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {t('settings.editBranch')} — {branch.code}
          </DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Field label={t('settings.nameAr')}>
            <Input value={v.nameAr} onChange={(e) => setV({ ...v, nameAr: e.target.value })} required />
          </Field>
          <Field label={t('settings.nameEn')}>
            <Input dir="ltr" value={v.nameEn} onChange={(e) => setV({ ...v, nameEn: e.target.value })} />
          </Field>
          <Field label={t('settings.address')}>
            <Input value={v.address} onChange={(e) => setV({ ...v, address: e.target.value })} />
          </Field>
          <Field label={t('settings.phone')}>
            <Input dir="ltr" value={v.phone} onChange={(e) => setV({ ...v, phone: e.target.value })} />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={save.isPending || !v.nameAr.trim()}>
              {t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function PosTab({ values }: { values: Values }) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const p = useDraft('pos.rules', values['pos.rules']);
  return (
    <>
      <Section title={t('settings.posRules')} footer={<SaveBar dirty={p.dirty} pending={p.save.isPending} onSave={() => p.save.mutate()} />}>
        <fieldset disabled={!can('settings.manage')} className="grid gap-4">
          <label className="flex items-start gap-3">
            <Checkbox className="mt-0.5" checked={p.value.autoPrintReceipt} onChange={(e) => p.set({ ...p.value, autoPrintReceipt: e.target.checked })} />
            <span>
              <span className="block text-sm font-medium">{t('settings.autoPrint')}</span>
              <span className="text-xs text-stone-500">{t('settings.autoPrintHint')}</span>
            </span>
          </label>
          <div className="max-w-xs">
            <Field label={t('settings.returnWindow')} hint={t('settings.returnWindowHint')}>
              <Input dir="ltr" type="number" min={0} max={365} value={p.value.returnWindowDays} onChange={(e) => p.set({ ...p.value, returnWindowDays: num(e.target.value) })} />
            </Field>
          </div>
        </fieldset>
      </Section>
      <LinkCard text={t('settings.discountsHint')} to="/roles" label={t('settings.openRoles')} show={can('users.manage')} />
      <DevicesCard />
    </>
  );
}

/** Cashier devices: rename, stop / start, add — without going to the till itself. */
function DevicesCard() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const { can } = useAuth();
  const qc = useQueryClient();
  const edit = can('settings.manage');
  const devices = useQuery({ queryKey: ['devices'], queryFn: ({ signal }) => api.get<Device[]>('/devices', signal) });
  const [renaming, setRenaming] = useState<Device | null>(null);
  const [stopping, setStopping] = useState<Device | null>(null);
  const [adding, setAdding] = useState(false);
  const done = () => {
    toast.success(t('settings.deviceSaved'));
    void qc.invalidateQueries({ queryKey: ['devices'] });
  };
  const setStatus = useMutation({
    mutationFn: (v: { id: string; status: 'ACTIVE' | 'INACTIVE' }) => api.patch(`/devices/${v.id}`, { status: v.status }),
    onSuccess: () => (done(), setStopping(null)),
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-2">
        <div>
          <CardTitle className="text-base">{t('settings.devices')}</CardTitle>
          <CardDescription>{t('settings.devicesHint')}</CardDescription>
        </div>
        {edit && (
          <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
            {t('settings.deviceAdd')}
          </Button>
        )}
      </CardHeader>
      <CardContent>
        <ListState query={devices} empty={!devices.data?.length} emptyHint={t('settings.noDevices')}>
          <Table>
            <thead>
              <Tr>
                <Th>{t('settings.deviceCode')}</Th>
                <Th>{t('settings.deviceName')}</Th>
                <Th>{t('settings.deviceBranch')}</Th>
                <Th>{t('settings.deviceStatus')}</Th>
                <Th>{t('settings.deviceShift')}</Th>
                <Th className="text-end">{t('settings.deviceCash')}</Th>
                {edit && <Th />}
              </Tr>
            </thead>
            <tbody>
              {devices.data?.map((d) => (
                <Tr key={d.id}>
                  <Td dir="ltr" className="text-start font-medium">{d.code}</Td>
                  <Td>{d.name}</Td>
                  <Td>{d.branch.nameAr}</Td>
                  <Td>
                    <Badge tone={d.status === 'ACTIVE' ? 'success' : 'muted'}>{d.status === 'ACTIVE' ? t('settings.deviceActive') : t('settings.deviceInactive')}</Badge>
                  </Td>
                  <Td dir="ltr" className="text-start">{d.openShift ? d.openShift.number : <span className="text-stone-500">{t('settings.deviceNoShift')}</span>}</Td>
                  <Td className="text-end tabular-nums">{d.cashAccount ? formatMoney(d.cashAccount.balance, locale) : '—'}</Td>
                  {edit && (
                    <Td className="whitespace-nowrap text-end">
                      <Button size="sm" variant="ghost" onClick={() => setRenaming(d)}>
                        {t('settings.deviceRename')}
                      </Button>
                      {d.status === 'ACTIVE' ? (
                        <Button size="sm" variant="ghost" disabled={!!d.openShift} title={d.openShift ? t('settings.deviceStopBlocked') : undefined} onClick={() => setStopping(d)}>
                          {t('settings.deviceStop')}
                        </Button>
                      ) : (
                        <Button size="sm" variant="ghost" disabled={setStatus.isPending} onClick={() => setStatus.mutate({ id: d.id, status: 'ACTIVE' })}>
                          {t('settings.deviceStart')}
                        </Button>
                      )}
                    </Td>
                  )}
                </Tr>
              ))}
            </tbody>
          </Table>
        </ListState>
      </CardContent>
      {renaming && <DeviceDialog device={renaming} onClose={() => setRenaming(null)} onSaved={done} />}
      {adding && <DeviceDialog onClose={() => setAdding(false)} onSaved={done} />}
      <ConfirmDialog
        open={!!stopping}
        onOpenChange={(o) => !o && setStopping(null)}
        title={t('settings.deviceStop')}
        description={t('settings.deviceStopConfirm', { name: stopping ? `${stopping.code} — ${stopping.name}` : '' })}
        confirmLabel={t('settings.deviceStop')}
        cancelLabel={t('common.cancel')}
        destructive
        pending={setStatus.isPending}
        onConfirm={() => stopping && setStatus.mutate({ id: stopping.id, status: 'INACTIVE' })}
      />
    </Card>
  );
}

function DeviceDialog({ device, onClose, onSaved }: { device?: Device; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation();
  const [code, setCode] = useState(device?.code ?? '');
  const [name, setName] = useState(device?.name ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: () => (device ? api.patch(`/devices/${device.id}`, { name }) : api.post('/devices', { code, name })),
    onSuccess: () => (onSaved(), onClose()),
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{device ? `${t('settings.deviceRename')} — ${device.code}` : t('settings.deviceAdd')}</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            setErrors({});
            save.mutate();
          }}
        >
          {!device && (
            <Field label={t('pos.deviceCode')} error={errors.code}>
              <Input dir="ltr" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} required autoFocus />
            </Field>
          )}
          <Field label={t('pos.deviceName')} error={errors.name}>
            <Input value={name} onChange={(e) => setName(e.target.value)} required autoFocus={!!device} />
          </Field>
          {!device && <p className="text-xs text-stone-500">{t('settings.deviceAddHint')}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={save.isPending || name.trim().length < 2 || (!device && !code.trim())}>
              {t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ProductsTab({ values }: { values: Values }) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const e = useDraft('product.expiryWarningDays', values['product.expiryWarningDays']);
  const r = useDraft('product.websiteReserveQty', values['product.websiteReserveQty']);
  const dirty = e.dirty || r.dirty;
  const saveBoth = () => {
    if (e.dirty) e.save.mutate();
    if (r.dirty) r.save.mutate();
  };
  return (
    <Section title={t('settings.tabs.products')} footer={<SaveBar dirty={dirty} pending={e.save.isPending || r.save.isPending} onSave={saveBoth} />}>
      <fieldset disabled={!can('settings.manage')} className="grid gap-4 sm:grid-cols-2">
        <Field label={t('settings.expiryDays')} hint={t('settings.expiryDaysHint')}>
          <Input dir="ltr" type="number" min={1} max={730} value={e.value} onChange={(x) => e.set(num(x.target.value))} />
        </Field>
        <Field label={t('settings.reserve')} hint={t('settings.reserveHint')}>
          <Input dir="ltr" type="number" min={0} value={r.value} onChange={(x) => r.set(num(x.target.value))} />
        </Field>
      </fieldset>
    </Section>
  );
}

function PrintingTab({ values, branches, receipt }: { values: Values; branches: Branch[]; receipt: ReceiptOptions }) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const p = useDraft('printing.receipt', values['printing.receipt']);
  const set = (patch: Partial<ReceiptSettings>) => p.set({ ...p.value, ...patch });
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-4 lg:grid-cols-[minmax(0,1fr)_auto]">
      <div className="grid min-w-0 gap-4">
        <Section title={t('settings.receipt')} footer={<SaveBar dirty={p.dirty} pending={p.save.isPending} onSave={() => p.save.mutate()} />}>
          <fieldset disabled={!can('settings.manage')} className="grid gap-4 sm:grid-cols-2">
            <Field label={t('settings.paper')}>
              <Select value={p.value.paper} onChange={(e) => set({ paper: e.target.value as ReceiptSettings['paper'] })}>
                <option value="80">{t('settings.paper80')}</option>
                <option value="58">{t('settings.paper58')}</option>
                <option value="A4">{t('settings.paperA4')}</option>
              </Select>
            </Field>
            {p.value.paper === '80' ? (
              <Field label={t('settings.width')} hint={t('settings.widthHint')}>
                <Input type="number" dir="ltr" min={7} max={8} step={0.1} value={p.value.widthMm / 10} onChange={(e) => set({ widthMm: Math.round(num(e.target.value) * 100) / 10 })} />
              </Field>
            ) : (
              <span className="max-sm:hidden" />
            )}
            <Field label={t('settings.header')}>
              <Input value={p.value.header} maxLength={300} onChange={(e) => set({ header: e.target.value })} />
            </Field>
            <Field label={t('settings.footer')}>
              <Input value={p.value.footer} maxLength={300} onChange={(e) => set({ footer: e.target.value })} />
            </Field>
            <div className="sm:col-span-2">
              <Field label={t('settings.returnPolicy')}>
                <Input value={p.value.returnPolicy} maxLength={300} onChange={(e) => set({ returnPolicy: e.target.value })} />
              </Field>
            </div>
            <div className="sm:col-span-2">
              <Field label={t('settings.qrCaption')} hint={t(p.value.qrLinkId ? 'settings.qrCaptionHint' : 'settings.qrNone')}>
                <Input value={p.value.qrCaption} maxLength={100} onChange={(e) => set({ qrCaption: e.target.value })} />
              </Field>
            </div>
          </fieldset>
          <fieldset disabled={!can('settings.manage')} className="grid gap-3 border-t border-stone-200 pt-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <p className="font-semibold">{t('settings.layout')}</p>
                <p className="text-xs text-stone-500">{t('settings.layoutHint')}</p>
              </div>
              <Button type="button" variant="outline" size="sm" onClick={() => set({ fields: receipt.defaults.fields })}>
                {t('settings.layoutReset')}
              </Button>
            </div>
            <ReceiptLayoutEditor value={p.value.fields} locked={receipt.locked} onChange={(fields) => set({ fields })} />
          </fieldset>
        </Section>
        <LinkCard title={t('qr.title')} text={t('qr.subtitle')} to="/qr" label={t('qr.open')} show={can('settings.manage')} />
        <LinkCard title={t('settings.labels')} text={t('settings.labelsHint')} to="/barcodes" label={t('settings.openLabels')} show={can('barcodes.print')} />
      </div>
      <div className="lg:sticky lg:top-4">
        <ReceiptPreview settings={p.value} branch={branches[0]!} />
      </div>
    </div>
  );
}

function HrTab() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <Section title={t('settings.payroll')} hint={t('settings.payrollHint')}>
      <div>
        <Button variant="outline" onClick={() => setOpen(true)}>
          {t('settings.openPayrollRules')}
        </Button>
      </div>
      {open && <RulesDialog onClose={() => setOpen(false)} />}
    </Section>
  );
}

function ShippingTab({ values }: { values: Values }) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const s = useDraft('shipping.rules', values['shipping.rules']);
  return (
    <>
      <Section title={t('settings.shippingRules')} footer={<SaveBar dirty={s.dirty} pending={s.save.isPending} onSave={() => s.save.mutate()} />}>
        <fieldset disabled={!can('settings.manage')} className="max-w-sm">
          <Field label={t('settings.freeShipping')} hint={t('settings.freeShippingHint')}>
            <Input dir="ltr" type="number" min={0} value={s.value.freeShippingFrom} onChange={(e) => s.set({ freeShippingFrom: num(e.target.value) })} />
          </Field>
        </fieldset>
      </Section>
      <LinkCard text={t('settings.ratesHint')} to="/carriers" label={t('settings.openCarriers')} show={can('shipping.manage')} />
    </>
  );
}

function SystemTab({ values }: { values: Values }) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const health = useHealth();
  const s = useDraft('system.security', values['system.security']);
  const set = (patch: Partial<Values['system.security']>) => s.set({ ...s.value, ...patch });
  const scan = useMutation({
    mutationFn: () => api.post<{ raised: number; resolved: number; skipped: boolean }>('/notifications/scan'),
    onSuccess: (r) => toast.success(t('settings.checked', { raised: r.raised, resolved: r.resolved })),
    onError: (e) => errorToast(e, t('common.error')),
  });
  const h = health.data;
  const uptime = h ? `${Math.floor(h.uptimeSeconds / 3600)}:${String(Math.floor((h.uptimeSeconds % 3600) / 60)).padStart(2, '0')}` : '—';
  return (
    <>
      <Section title={t('settings.security')} hint={t('settings.securityHint')} footer={<SaveBar dirty={s.dirty} pending={s.save.isPending} onSave={() => s.save.mutate()} />}>
        <fieldset disabled={!can('settings.manage')} className="grid items-end gap-4 sm:grid-cols-3">
          <Field label={t('settings.maxAttempts')}>
            <Input dir="ltr" type="number" min={3} max={20} value={s.value.loginMaxAttempts} onChange={(e) => set({ loginMaxAttempts: num(e.target.value) })} />
          </Field>
          <Field label={t('settings.lockMinutes')}>
            <Input dir="ltr" type="number" min={1} max={1440} value={s.value.loginLockMinutes} onChange={(e) => set({ loginLockMinutes: num(e.target.value) })} />
          </Field>
          <Field label={t('settings.sessionHours')}>
            <Input dir="ltr" type="number" min={1} max={72} value={s.value.sessionTtlHours} onChange={(e) => set({ sessionTtlHours: num(e.target.value) })} />
          </Field>
        </fieldset>
      </Section>
      <Section title={t('settings.alerts')} hint={t('settings.alertsHint')}>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" asChild>
            <Link to="/notifications/rules">
              <Bell />
              {t('settings.openRules')}
            </Link>
          </Button>
          <Button variant="outline" onClick={() => scan.mutate()} disabled={scan.isPending}>
            <RefreshCw className={cn(scan.isPending && 'animate-spin')} />
            {t('settings.checkNow')}
          </Button>
        </div>
      </Section>
      <Section title={t('settings.systemInfo')}>
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          {[
            [t('settings.version'), h?.version ?? '—'],
            [t('settings.database'), h ? <span className="inline-flex items-center gap-2"><StatusDot ok={h.database === 'up'} />{h.database === 'up' ? t('online') : t('offline')}</span> : '—'],
            [t('settings.migrations'), h?.migrations ?? '—'],
            [t('settings.timeZone'), h?.timeZone ?? '—'],
            [t('settings.uptime'), uptime],
          ].map(([k, v], n) => (
            <div key={n} className="flex justify-between gap-3 border-b border-stone-200 pb-2">
              <dt className="text-stone-500">{k}</dt>
              <dd className="tabular-nums" dir="ltr">
                {v}
              </dd>
            </div>
          ))}
        </dl>
      </Section>
    </>
  );
}

function LinkCard({ title, text, to, label, show }: { title?: string; text: string; to: string; label: string; show: boolean }) {
  return (
    <Card>
      <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
        <div className="min-w-0">
          {title && <div className="font-semibold">{title}</div>}
          <p className="text-sm text-stone-500">{text}</p>
        </div>
        {show && (
          <Button variant="outline" size="sm" asChild>
            <Link to={to}>
              <ExternalLink />
              {label}
            </Link>
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
