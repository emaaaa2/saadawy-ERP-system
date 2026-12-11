import { printWhenReady } from '@/components/PrintArea';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowRight, Banknote, CheckCircle2, Plus, Printer, RefreshCw, Settings2, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, Checkbox, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { LinkRow, ListState, Stepper } from '@/components/ui/states';
import { formatDateTime, type Locale } from '@/i18n';
import { formatDate, formatMoney } from '@/lib/format';
import { cn } from '@/lib/utils';
import {
  ADDITION_TYPES,
  type Adjustment,
  ADJUSTMENT_TYPES,
  type AdjustmentType,
  monthLabel,
  type PayrollItem,
  type PayrollLine,
  type PayrollRules,
  type PayrollRun,
  type PayrollRunSummary,
  previousMonth,
  runTone,
  thisMonth,
  useEmployees,
  usePayrollRules,
} from './types';

interface CashAccount {
  id: string;
  name: string;
  isDefault: boolean;
  balance?: string | null;
}
const useCashAccounts = () => useQuery({ queryKey: ['financial-accounts'], queryFn: ({ signal }) => api.get<CashAccount[]>('/financial-accounts', signal) });

export function PayrollPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const navigate = useNavigate();
  const [tab, setTab] = useState<'runs' | 'adjustments'>('runs');
  const [creating, setCreating] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [month, setMonth] = useState(thisMonth());
  const runs = useQuery({ queryKey: ['payroll-runs'], queryFn: ({ signal }) => api.get<PayrollRunSummary[]>('/payroll/runs', signal) });

  return (
    <div className="mx-auto grid max-w-7xl grid-cols-[minmax(0,1fr)] gap-4">
      <PageHeader
        title={t('payroll.title')}
        subtitle={t('payroll.subtitle')}
        actions={
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => setRulesOpen(true)}>
              <Settings2 />
              {t('payroll.rules')}
            </Button>
            <Button onClick={() => setCreating(true)}>
              <Plus />
              {t('payroll.newRun')}
            </Button>
          </div>
        }
      />
      <div className="flex border-b border-stone-200" role="tablist">
        {(['runs', 'adjustments'] as const).map((k) => (
          <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)} className={cn('-mb-px shrink-0 whitespace-nowrap border-b-2 px-4 py-2 text-sm', tab === k ? 'border-gold font-semibold' : 'border-transparent text-stone-500 hover:text-ink')}>
            {k === 'runs' ? t('payroll.runs') : t('payroll.adjustmentsTab')}
          </button>
        ))}
      </div>
      {tab === 'runs' ? (
        <Card>
          <Table>
            <thead>
              <Tr className="hover:bg-transparent">
                <Th>{t('payroll.number')}</Th>
                <Th>{t('payroll.month')}</Th>
                <Th>{t('payroll.branch')}</Th>
                <Th>{t('payroll.employees')}</Th>
                <Th className="text-end">{t('payroll.net')}</Th>
                <Th className="text-end">{t('payroll.paid')}</Th>
                <Th>{t('payroll.status')}</Th>
              </Tr>
            </thead>
            <tbody>
              {runs.data?.map((r) => (
                <LinkRow key={r.id} label={r.number} onOpen={() => navigate(`/payroll/runs/${r.id}`)}>
                  <Td className="whitespace-nowrap font-medium tabular">{r.number}</Td>
                  <Td className="whitespace-nowrap">{monthLabel(r.month, locale)}</Td>
                  <Td>{r.branch.nameAr}</Td>
                  <Td className="tabular">{r.employees}</Td>
                  <Td className="text-end tabular">{formatMoney(r.netTotal, locale)}</Td>
                  <Td className="text-end tabular">{formatMoney(r.paidTotal, locale)}</Td>
                  <Td>
                    <Badge tone={runTone[r.status]}>{t(`payroll.st.${r.status}`)}</Badge>
                  </Td>
                </LinkRow>
              ))}
            </tbody>
          </Table>
          <ListState
            query={runs}
            empty={runs.data?.length === 0}
            emptyHint={t('payroll.emptyRuns')}
            emptyAction={
              <Button onClick={() => setCreating(true)}>
                <Plus />
                {t('payroll.newRun')}
              </Button>
            }
          />
        </Card>
      ) : (
        <Card>
          <div className="flex items-end gap-3 border-b border-stone-200 p-3">
            <label className="grid gap-1 text-xs text-stone-500">
              {t('payroll.month')}
              <Input type="month" dir="ltr" className="w-44" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} />
            </label>
          </div>
          <AdjustmentsTable month={month} />
        </Card>
      )}
      {creating && <NewRunDialog onClose={() => setCreating(false)} />}
      {rulesOpen && <RulesDialog onClose={() => setRulesOpen(false)} />}
    </div>
  );
}

function NewRunDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const { me } = useAuth();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [month, setMonth] = useState(previousMonth());
  const [branchId, setBranchId] = useState(me?.branches[0]?.id ?? '');
  const create = useMutation({
    mutationFn: () => api.post<PayrollRun>('/payroll/runs', { month, branchId }),
    onSuccess: (r) => {
      toast.success(t('payroll.created', { number: r.number }));
      void qc.invalidateQueries({ queryKey: ['payroll-runs'] });
      navigate(`/payroll/runs/${r.id}`);
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('payroll.newRun')}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-3">
          <Field label={t('payroll.month')}>
            <Input type="month" dir="ltr" value={month} onChange={(e) => setMonth(e.target.value)} />
          </Field>
          <Field label={t('payroll.branch')}>
            <Select value={branchId} onChange={(e) => setBranchId(e.target.value)}>
              {me?.branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.nameAr}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button onClick={() => create.mutate()} disabled={!month || !branchId || create.isPending}>
            {t('payroll.newRun')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RulesDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const qc = useQueryClient();
  const rules = usePayrollRules();
  const [r, setR] = useState<PayrollRules | null>(null);
  const v = r ?? rules.data ?? null;
  const editable = can('settings.manage');
  const save = useMutation({
    mutationFn: () => api.put('/settings/payroll.rules', { value: v }),
    onSuccess: () => {
      toast.success(t('payroll.rulesSaved'));
      void qc.invalidateQueries({ queryKey: ['settings', 'payroll.rules'] });
      void qc.invalidateQueries({ queryKey: ['payroll-run'] });
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  if (!v) return null;
  const set = (patch: Partial<PayrollRules>) => setR({ ...v, ...patch });
  const num = (value: string) => (value === '' ? 0 : Number(value));
  const toggle = (label: string, enabled: boolean, onChange: (on: boolean) => void, children?: React.ReactNode) => (
    <div className={cn('rounded-lg border p-3', enabled ? 'border-gold/60 bg-champagne/10' : 'border-stone-200')}>
      <label className="flex items-center justify-between gap-3 font-medium">
        <span>{label}</span>
        <span className="flex items-center gap-2 text-xs text-stone-500">
          {enabled ? t('payroll.enabled') : t('payroll.disabled')}
          <Checkbox checked={enabled} disabled={!editable} onChange={(e) => onChange(e.target.checked)} />
        </span>
      </label>
      {enabled && children && <div className="mt-3 grid gap-3 sm:grid-cols-2">{children}</div>}
    </div>
  );
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t('payroll.rulesTitle')}</DialogTitle>
          <DialogDescription>{t('payroll.rulesHint')}</DialogDescription>
        </DialogHeader>
        <fieldset disabled={!editable} className="grid gap-3">
          <div className="grid gap-3 sm:grid-cols-4">
            <Field label={t('payroll.daysPerMonth')}>
              <Input dir="ltr" inputMode="numeric" value={v.daysPerMonth} onChange={(e) => set({ daysPerMonth: num(e.target.value) })} />
            </Field>
            <Field label={t('payroll.dailyHours')}>
              <Input dir="ltr" inputMode="decimal" value={v.dailyHours} onChange={(e) => set({ dailyHours: num(e.target.value) })} />
            </Field>
            <Field label={t('payroll.monthlyLeaveDays')}>
              <Input dir="ltr" inputMode="numeric" value={v.monthlyLeaveDays} onChange={(e) => set({ monthlyLeaveDays: num(e.target.value) })} />
            </Field>
            <Field label={t('payroll.annualLeaveDays')}>
              <Input dir="ltr" inputMode="numeric" value={v.annualLeaveDays ?? 21} onChange={(e) => set({ annualLeaveDays: num(e.target.value) })} />
            </Field>
            <Field label={t('payroll.workStart')}>
              <Input type="time" dir="ltr" value={v.workStart} onChange={(e) => set({ workStart: e.target.value })} />
            </Field>
          </div>
          {toggle(t('payroll.absenceRule'), v.absence.enabled, (on) => set({ absence: { ...v.absence, enabled: on } }), (
            <Field label={t('payroll.absenceDays')}>
              <Input dir="ltr" inputMode="decimal" value={v.absence.days} onChange={(e) => set({ absence: { ...v.absence, days: num(e.target.value) } })} />
            </Field>
          ))}
          {toggle(t('payroll.lateRule'), v.late.enabled, (on) => set({ late: { ...v.late, enabled: on } }), (
            <>
              <Field label={t('payroll.graceMinutes')}>
                <Input dir="ltr" inputMode="numeric" value={v.late.graceMinutes} onChange={(e) => set({ late: { ...v.late, graceMinutes: num(e.target.value) } })} />
              </Field>
              <Field label={t('payroll.multiplier')}>
                <Input dir="ltr" inputMode="decimal" value={v.late.multiplier} onChange={(e) => set({ late: { ...v.late, multiplier: num(e.target.value) } })} />
              </Field>
            </>
          ))}
          {toggle(t('payroll.overtimeRule'), v.overtime.enabled, (on) => set({ overtime: { ...v.overtime, enabled: on } }), (
            <Field label={t('payroll.multiplier')}>
              <Input dir="ltr" inputMode="decimal" value={v.overtime.multiplier} onChange={(e) => set({ overtime: { ...v.overtime, multiplier: num(e.target.value) } })} />
            </Field>
          ))}
          {toggle(t('payroll.excessLeaveRule'), v.excessLeave.enabled, (on) => set({ excessLeave: { enabled: on } }))}
          {toggle(t('payroll.commissionRule'), v.commission.enabled, (on) => set({ commission: { enabled: on } }))}
        </fieldset>
        {!editable && <p className="text-sm text-stone-500">{t('payroll.rulesReadOnly')}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {editable ? t('common.cancel') : t('common.close')}
          </Button>
          {editable && (
            <Button onClick={() => save.mutate()} disabled={!r || save.isPending}>
              {t('common.save')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Adjustments of one employee (all months) or of one month (all employees), with add / delete. */
export function AdjustmentsTable({ employeeId, month }: { employeeId?: string; month?: string }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Adjustment | null>(null);
  const params = new URLSearchParams(Object.entries({ employeeId: employeeId ?? '', month: month ?? '' }).filter(([, v]) => v) as [string, string][]);
  const list = useQuery({ queryKey: ['payroll-adjustments', params.toString()], queryFn: ({ signal }) => api.get<Adjustment[]>(`/payroll/adjustments?${params}`, signal) });
  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/payroll/adjustments/${id}`),
    onSuccess: () => {
      toast.success(t('payroll.deleted'));
      setRemoving(null);
      for (const k of ['payroll-adjustments', 'payroll-run', 'financial-accounts']) void qc.invalidateQueries({ queryKey: [k] });
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <>
      <div className="flex justify-end border-b border-stone-100 px-3 py-2">
        <Button size="sm" onClick={() => setAdding(true)}>
          <Plus />
          {t('payroll.adj.new')}
        </Button>
      </div>
      <Table>
        <thead>
          <Tr className="hover:bg-transparent">
            {!employeeId && <Th>{t('payroll.adj.employee')}</Th>}
            <Th>{t('payroll.adj.type')}</Th>
            <Th className="text-end">{t('payroll.adj.amount')}</Th>
            {!month && <Th>{t('payroll.adj.month')}</Th>}
            <Th>{t('payroll.adj.reason')}</Th>
            <Th>{t('payroll.status')}</Th>
            <Th />
          </Tr>
        </thead>
        <tbody>
          {list.data?.map((a) => {
            const add = ADDITION_TYPES.includes(a.type);
            const locked = !!a.run && a.run.status !== 'DRAFT';
            return (
              <Tr key={a.id}>
                {!employeeId && (
                  <Td>
                    <Link to={`/employees/${a.employeeId}`} className="hover:underline">
                      {a.employee.name}
                    </Link>
                  </Td>
                )}
                <Td>
                  <Badge tone={add ? 'success' : a.type === 'ADVANCE' ? 'warning' : 'danger'}>{t(`payroll.adj.t.${a.type}`)}</Badge>
                </Td>
                <Td className={cn('text-end tabular', add ? 'text-olive' : 'text-red-700')}>
                  {add ? '+' : '−'}
                  {formatMoney(a.amount, locale)}
                </Td>
                {!month && <Td className="whitespace-nowrap">{monthLabel(a.effectiveMonth, locale)}</Td>}
                <Td className="text-stone-600">{a.reason}</Td>
                <Td className="whitespace-nowrap text-xs">
                  {a.run ? (
                    <Link to={`/payroll/runs/${a.run.id}`} className="hover:underline">
                      {t('payroll.adj.inRun')} {a.run.number}
                    </Link>
                  ) : (
                    <span className="text-stone-500">{t('payroll.adj.open')}</span>
                  )}
                </Td>
                <Td>
                  {!locked && (
                    <Button size="icon" variant="ghost" title={t('payroll.adj.remove')} aria-label={t('payroll.adj.remove')} onClick={() => setRemoving(a)}>
                      <Trash2 />
                    </Button>
                  )}
                </Td>
              </Tr>
            );
          })}
        </tbody>
      </Table>
      <ListState query={list} empty={list.data?.length === 0} emptyHint={t('payroll.adj.empty')} />
      {adding && <AdjustmentDialog employeeId={employeeId} month={month} onClose={() => setAdding(false)} />}
      <ConfirmDialog
        open={!!removing}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={t('payroll.adj.removeTitle')}
        description={removing?.type === 'ADVANCE' ? t('payroll.adj.removeAdvance') : t('payroll.adj.removeBody')}
        confirmLabel={t('payroll.adj.remove')}
        cancelLabel={t('common.cancel')}
        destructive
        pending={remove.isPending}
        onConfirm={() => removing && remove.mutate(removing.id)}
      />
    </>
  );
}

function AdjustmentDialog({ employeeId, month, onClose }: { employeeId?: string; month?: string; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const employees = useEmployees();
  const accounts = useCashAccounts();
  const [f, setF] = useState({ employeeId: employeeId ?? '', type: 'BONUS' as AdjustmentType, amount: '', effectiveMonth: month ?? thisMonth(), reason: '', accountId: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const accountId = f.accountId || accounts.data?.find((a) => a.isDefault)?.id || accounts.data?.[0]?.id || '';
  const save = useMutation({
    mutationFn: () => api.post('/payroll/adjustments', { ...f, accountId: f.type === 'ADVANCE' ? accountId : null }),
    onSuccess: () => {
      toast.success(t('payroll.adj.saved'));
      for (const k of ['payroll-adjustments', 'payroll-run', 'financial-accounts']) void qc.invalidateQueries({ queryKey: [k] });
      onClose();
    },
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('payroll.adj.new')}</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          {!employeeId && (
            <div className="sm:col-span-2">
              <Field label={t('payroll.adj.employee')} error={errors.employeeId}>
                <Select required value={f.employeeId} onChange={(e) => setF({ ...f, employeeId: e.target.value })}>
                  <option value="" />
                  {employees.data?.map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.code} — {e.name}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          )}
          <Field label={t('payroll.adj.type')} error={errors.type}>
            <Select value={f.type} onChange={(e) => setF({ ...f, type: e.target.value as AdjustmentType })}>
              <optgroup label={t('payroll.adj.kind.add')}>
                {ADJUSTMENT_TYPES.filter((x) => ADDITION_TYPES.includes(x)).map((x) => (
                  <option key={x} value={x}>
                    {t(`payroll.adj.t.${x}`)}
                  </option>
                ))}
              </optgroup>
              <optgroup label={t('payroll.adj.kind.ded')}>
                {ADJUSTMENT_TYPES.filter((x) => !ADDITION_TYPES.includes(x)).map((x) => (
                  <option key={x} value={x}>
                    {t(`payroll.adj.t.${x}`)}
                  </option>
                ))}
              </optgroup>
            </Select>
          </Field>
          <Field label={t('payroll.adj.amount')} error={errors.amount}>
            <Input dir="ltr" inputMode="decimal" required value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} />
          </Field>
          <Field label={t('payroll.adj.month')} error={errors.effectiveMonth}>
            <Input type="month" dir="ltr" required value={f.effectiveMonth} onChange={(e) => setF({ ...f, effectiveMonth: e.target.value })} />
          </Field>
          {f.type === 'ADVANCE' && (
            <Field label={t('payroll.adj.account')} error={errors.accountId}>
              <Select value={accountId} onChange={(e) => setF({ ...f, accountId: e.target.value })}>
                {accounts.data?.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                    {a.balance != null ? ` (${formatMoney(a.balance, locale)})` : ''}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <div className="sm:col-span-2">
            <Field label={t('payroll.adj.reason')} error={errors.reason} hint={f.type === 'ADVANCE' ? t('payroll.adj.advanceHint') : undefined}>
              <Input required value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} />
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

/** Human label of one payslip line, e.g. "خصم غياب (2 يوم)". */
function useItemLabel() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  return (i: PayrollItem) => {
    const d = i.detail ?? {};
    if (i.key === 'adjustment') return `${t(`payroll.adj.t.${i.adjustmentType}`)}${d.reason ? ` — ${d.reason}` : ''}`;
    if (i.key === 'base') return d.days !== undefined && d.days !== d.of ? t('payroll.item.baseProrated', d) : t('payroll.item.base');
    if (i.key === 'commission') return t('payroll.item.commission', { percent: d.percent, sales: formatMoney(String(d.sales ?? 0), locale) });
    return t(`payroll.item.${i.key}`, d);
  };
}

const STEPS = ['DRAFT', 'APPROVED', 'PAID'] as const;

export function PayrollRunPage() {
  const { id } = useParams();
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const { can } = useAuth();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [selected, setSelected] = useState<string[]>([]);
  const [paying, setPaying] = useState<string[] | null>(null);
  const [confirm, setConfirm] = useState<'approve' | 'delete' | null>(null);
  const [slip, setSlip] = useState<PayrollLine | null>(null);
  const run = useQuery({ queryKey: ['payroll-run', id], queryFn: ({ signal }) => api.get<PayrollRun>(`/payroll/runs/${id}`, signal) });
  const refresh = () => {
    for (const k of ['payroll-run', 'payroll-runs', 'payroll-adjustments', 'financial-accounts']) void qc.invalidateQueries({ queryKey: [k] });
  };
  const act = useMutation({
    mutationFn: (kind: 'recompute' | 'approve' | 'delete') => (kind === 'delete' ? api.delete(`/payroll/runs/${id}`) : api.post<PayrollRun>(`/payroll/runs/${id}/${kind}`)),
    onSuccess: (_r, kind) => {
      setConfirm(null);
      toast.success(t(kind === 'recompute' ? 'payroll.recomputed' : kind === 'approve' ? 'payroll.approved' : 'payroll.deleted'));
      if (kind === 'delete') {
        void qc.invalidateQueries({ queryKey: ['payroll-runs'] });
        return navigate('/payroll');
      }
      refresh();
    },
    onError: (e) => {
      setConfirm(null);
      errorToast(e, t('common.error'));
      refresh();
    },
  });
  const r = run.data;
  if (!r) return <ListState query={run} empty={false} />;
  const canPay = can('finance.accounts.manage');
  const unpaid = r.lines.filter((l) => !l.paidAt);
  const negative = r.lines.some((l) => Number(l.netPay) < 0);
  const stepIndex = r.status === 'PAID' ? 3 : STEPS.indexOf(r.status);

  return (
    <div className="mx-auto grid max-w-7xl grid-cols-[minmax(0,1fr)] gap-4">
      <Link to="/payroll" className="flex w-fit items-center gap-1 text-sm text-stone-500 hover:text-ink">
        <ArrowRight className="size-4 ltr:rotate-180" />
        {t('payroll.title')}
      </Link>
      <PageHeader
        title={`${r.number} — ${monthLabel(r.month, locale)}`}
        subtitle={`${r.branch.nameAr} · ${t('payroll.createdBy')}: ${r.createdByName ?? '—'}${r.approvedByName ? ` · ${t('payroll.approvedBy')}: ${r.approvedByName} (${formatDateTime(r.approvedAt!, locale)})` : ''}`}
        actions={
          <div className="flex flex-wrap gap-2">
            {r.status === 'DRAFT' && (
              <>
                <Button variant="ghost" onClick={() => setConfirm('delete')}>
                  <Trash2 />
                  {t('payroll.deleteRun')}
                </Button>
                <Button variant="outline" onClick={() => act.mutate('recompute')} disabled={act.isPending}>
                  <RefreshCw />
                  {t('payroll.recompute')}
                </Button>
                <Button onClick={() => setConfirm('approve')} disabled={r.stale || negative || act.isPending}>
                  <CheckCircle2 />
                  {t('payroll.approve')}
                </Button>
              </>
            )}
            {r.status === 'APPROVED' && canPay && (
              <>
                {selected.length > 0 && (
                  <Button variant="outline" onClick={() => setPaying(selected)}>
                    <Banknote />
                    {t('payroll.paySelected', { n: selected.length })}
                  </Button>
                )}
                <Button onClick={() => setPaying(unpaid.map((l) => l.id))}>
                  <Banknote />
                  {t('payroll.payAll')}
                </Button>
              </>
            )}
          </div>
        }
      />
      <Card>
        <CardContent className="pt-5">
          <Stepper steps={STEPS.map((s) => ({ key: s, label: t(`payroll.steps.${s}`) }))} current={stepIndex} />
        </CardContent>
      </Card>
      {r.status === 'DRAFT' && r.stale && (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-amber-300 bg-champagne/30 p-3 text-sm">
          <AlertTriangle className="size-5 text-amber-700" />
          <span className="flex-1">{t('payroll.stale')}</span>
          <Button size="sm" onClick={() => act.mutate('recompute')} disabled={act.isPending}>
            <RefreshCw />
            {t('payroll.recompute')}
          </Button>
        </div>
      )}
      {negative && r.status === 'DRAFT' && (
        <div role="alert" className="flex items-center gap-3 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:bg-red-950/30">
          <AlertTriangle className="size-5" />
          {t('payroll.negative')}
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-3 xl:grid-cols-5">
        {(
          [
            ['base', r.totals.base, ''],
            ['additions', r.totals.additions, 'text-olive'],
            ['deductions', r.totals.deductions, 'text-red-700'],
            ['netPay', r.totals.net, 'font-bold'],
            ['paid', r.totals.paid, ''],
          ] as const
        ).map(([k, v, cls]) => (
          <Card key={k}>
            <CardContent className="pt-5">
              <div className="text-xs text-stone-500">{t(`payroll.${k}`)}</div>
              <div className={cn('mt-1 text-lg tabular', cls)}>{formatMoney(v, locale)}</div>
            </CardContent>
          </Card>
        ))}
      </div>
      <Card>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              {r.status === 'APPROVED' && canPay && <Th className="w-8" />}
              <Th>{t('employees.name')}</Th>
              <Th>{t('payroll.days')}</Th>
              <Th className="text-end">{t('payroll.base')}</Th>
              <Th className="text-end">{t('payroll.additions')}</Th>
              <Th className="text-end">{t('payroll.deductions')}</Th>
              <Th className="text-end">{t('payroll.netPay')}</Th>
              <Th>{t('payroll.status')}</Th>
              <Th />
            </Tr>
          </thead>
          <tbody>
            {r.lines.map((l) => (
              <Tr key={l.id}>
                {r.status === 'APPROVED' && canPay && (
                  <Td>
                    {!l.paidAt && (
                      <Checkbox
                        aria-label={l.employee.name}
                        checked={selected.includes(l.id)}
                        onChange={(e) => setSelected((s) => (e.target.checked ? [...s, l.id] : s.filter((x) => x !== l.id)))}
                      />
                    )}
                  </Td>
                )}
                <Td>
                  <div className="font-medium">{l.employee.name}</div>
                  <div className="text-xs text-stone-500">
                    {l.employee.code} {l.employee.jobTitle ? `· ${l.employee.jobTitle}` : ''}
                  </div>
                </Td>
                <Td className="tabular text-stone-600">{l.breakdown.attendance?.present ?? 0}</Td>
                <Td className="text-end tabular">{formatMoney(l.baseSalary, locale)}</Td>
                <Td className="text-end tabular text-olive">{Number(l.additions) ? formatMoney(l.additions, locale) : '—'}</Td>
                <Td className="text-end tabular text-red-700">{Number(l.deductions) ? formatMoney(l.deductions, locale) : '—'}</Td>
                <Td className={cn('text-end font-semibold tabular', Number(l.netPay) < 0 && 'text-red-700')}>{formatMoney(l.netPay, locale)}</Td>
                <Td className="whitespace-nowrap text-xs">
                  {r.status === 'DRAFT' ? (
                    <span className="text-stone-400">—</span>
                  ) : l.paidAt ? (
                    <Badge tone="success" title={l.paidFromAccountName ?? ''}>
                      {t('payroll.paidAt')} {formatDate(l.paidAt, locale)}
                    </Badge>
                  ) : (
                    <Badge tone="warning">{t('payroll.notPaid')}</Badge>
                  )}
                </Td>
                <Td>
                  <Button size="sm" variant="ghost" onClick={() => setSlip(l)}>
                    <Printer />
                    {t('payroll.payslip')}
                  </Button>
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
        <ListState query={run} empty={r.lines.length === 0} emptyHint={t('employees.emptyHint')} />
      </Card>
      <ConfirmDialog
        open={confirm === 'approve'}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={t('payroll.approveTitle', { month: monthLabel(r.month, locale) })}
        description={t('payroll.approveBody', { net: formatMoney(r.totals.net, locale) })}
        confirmLabel={t('payroll.approve')}
        cancelLabel={t('common.cancel')}
        pending={act.isPending}
        onConfirm={() => act.mutate('approve')}
      />
      <ConfirmDialog
        open={confirm === 'delete'}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={t('payroll.deleteRunTitle')}
        description={t('payroll.deleteRunBody')}
        confirmLabel={t('payroll.deleteRun')}
        cancelLabel={t('common.cancel')}
        destructive
        pending={act.isPending}
        onConfirm={() => act.mutate('delete')}
      />
      {paying && (
        <PayDialog
          run={r}
          lineIds={paying}
          onClose={() => setPaying(null)}
          onPaid={() => {
            setPaying(null);
            setSelected([]);
            refresh();
          }}
        />
      )}
      {slip && <PayslipDialog run={r} line={slip} onClose={() => setSlip(null)} />}
    </div>
  );
}

function PayDialog({ run, lineIds, onClose, onPaid }: { run: PayrollRun; lineIds: string[]; onClose: () => void; onPaid: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const accounts = useCashAccounts();
  const [accountId, setAccountId] = useState('');
  const chosen = accountId || accounts.data?.find((a) => a.isDefault)?.id || accounts.data?.[0]?.id || '';
  const lines = run.lines.filter((l) => lineIds.includes(l.id));
  const total = lines.reduce((s, l) => s + Number(l.netPay), 0);
  const all = lines.length === run.lines.filter((l) => !l.paidAt).length;
  const pay = useMutation({
    mutationFn: () => api.post(`/payroll/runs/${run.id}/pay`, { accountId: chosen, ...(all ? {} : { lineIds }) }),
    onSuccess: () => {
      toast.success(t('payroll.paidOk', { total: formatMoney(total, locale) }));
      onPaid();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('payroll.payTitle')}</DialogTitle>
          <DialogDescription>
            {run.number} — {monthLabel(run.month, locale)}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <Field label={t('payroll.payFrom')}>
            <Select value={chosen} onChange={(e) => setAccountId(e.target.value)}>
              {accounts.data?.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                  {a.balance != null ? ` (${formatMoney(a.balance, locale)})` : ''}
                </option>
              ))}
            </Select>
          </Field>
          <div className="max-h-48 overflow-y-auto rounded-md border border-stone-200 text-sm">
            {lines.map((l) => (
              <div key={l.id} className="flex justify-between border-b border-stone-100 px-3 py-1.5 last:border-0">
                <span>{l.employee.name}</span>
                <span className="tabular">{formatMoney(l.netPay, locale)}</span>
              </div>
            ))}
          </div>
          <div className="flex justify-between text-base font-semibold">
            <span>{t('payroll.payTotal')}</span>
            <span className="tabular">{formatMoney(total, locale)}</span>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button onClick={() => pay.mutate()} disabled={!chosen || pay.isPending}>
            <Banknote />
            {t('payroll.pay')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PayslipDialog({ run, line, onClose }: { run: PayrollRun; line: PayrollLine; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const label = useItemLabel();
  const b = line.breakdown;
  const adds = b.items.filter((i) => i.kind === 'ADD');
  const deds = b.items.filter((i) => i.kind === 'DED');
  const body = (
    <div className="payslip grid gap-3 text-sm">
      <div className="flex items-start justify-between gap-3 border-b border-stone-200 pb-3">
        <div>
          <div className="text-lg font-semibold">{t('payroll.payslipTitle', { month: monthLabel(run.month, locale) })}</div>
          <div className="text-stone-500">
            {run.number} · {run.branch.nameAr}
          </div>
        </div>
        <img src="/brand/logo-trimmed.svg" alt="" className="h-10 w-auto" onError={(e) => (e.currentTarget.style.display = 'none')} />
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div>
          <span className="text-stone-500">{t('employees.name')}: </span>
          <b>{line.employee.name}</b>
        </div>
        <div>
          <span className="text-stone-500">{t('employees.code')}: </span>
          <span className="tabular">{line.employee.code}</span>
        </div>
        <div>
          <span className="text-stone-500">{t('employees.jobTitle')}: </span>
          {line.employee.jobTitle ?? '—'}
        </div>
        <div>
          <span className="text-stone-500">{t('employees.baseSalary')}: </span>
          <span className="tabular">{formatMoney(b.salary, locale)}</span>
        </div>
        <div className="col-span-2 text-xs text-stone-500">
          {t('payroll.rates', { daily: formatMoney(b.rates.daily, locale), hourly: formatMoney(b.rates.hourly, locale) })} ·{' '}
          {(['PRESENT', 'ABSENT', 'LEAVE'] as const).map((s) => `${t(`attendance.st.${s}`)} ${b.attendance?.[s.toLowerCase() as 'present' | 'absent' | 'leave'] ?? 0}`).join(' · ')}
          {b.attendance?.annualLeave ? ` · ${t('attendance.st.ANNUAL_LEAVE')} ${b.attendance.annualLeave}` : ''}
        </div>
      </div>
      {[
        [t('payroll.additions'), adds, 'text-olive'],
        [t('payroll.deductions'), deds, 'text-red-700'],
      ].map(([title, items, cls]) =>
        (items as PayrollItem[]).length ? (
          <div key={title as string}>
            <div className="mb-1 font-medium">{title as string}</div>
            {(items as PayrollItem[]).map((i, n) => (
              <div key={n} className="flex justify-between border-b border-dashed border-stone-200 py-1">
                <span>{label(i)}</span>
                <span className={cn('tabular', cls as string)}>{formatMoney(i.amount, locale)}</span>
              </div>
            ))}
          </div>
        ) : null,
      )}
      <div className="flex justify-between rounded-md bg-tint/50 px-3 py-2 text-base font-bold">
        <span>{t('payroll.netPay')}</span>
        <span className="tabular">{formatMoney(line.netPay, locale)}</span>
      </div>
      <div className="text-xs text-stone-500">{line.paidAt ? `${t('payroll.paidAt')} ${formatDateTime(line.paidAt, locale)}${line.paidFromAccountName ? ` — ${line.paidFromAccountName}` : ''}` : t('payroll.notPaid')}</div>
      <div className="mt-6 hidden grid-cols-2 gap-8 text-xs text-stone-500 print:grid">
        <div className="border-t border-stone-400 pt-1">{t('payroll.approvedBy')}</div>
        <div className="border-t border-stone-400 pt-1">{t('employees.name')}</div>
      </div>
    </div>
  );
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader className="sr-only">
          <DialogTitle>{t('payroll.payslip')}</DialogTitle>
        </DialogHeader>
        {body}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('common.close')}
          </Button>
          <Button onClick={() => void printWhenReady()}>
            <Printer />
            {t('payroll.print')}
          </Button>
        </DialogFooter>
        {createPortal(
          <div id="print-area" dir={i18n.dir()}>
            <style>{`
              @media screen { #print-area { display: none; } }
              @media print {
                @page { size: A5; margin: 12mm; }
                html, body { background: #fff !important; }
                body > *:not(#print-area) { display: none !important; }
                #print-area { color: #000; font-size: 12px; }
              }
            `}</style>
            {body}
          </div>,
          document.body,
        )}
      </DialogContent>
    </Dialog>
  );
}
