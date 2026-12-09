import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Pencil, Plus } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import { displayPhone } from '@/customers/CustomersPages';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, CardHeader, CardTitle, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { LinkRow, ListState } from '@/components/ui/states';
import type { Locale } from '@/i18n';
import { formatDate, formatMoney } from '@/lib/format';
import { AdjustmentsTable } from './PayrollPages';
import { attendanceTone, type AttendanceRecord, type Employee, employeeTone, type EmployeeStatus, monthLabel, thisMonth, usePayrollRules } from './types';

const STATUSES: EmployeeStatus[] = ['ACTIVE', 'ON_LEAVE', 'SUSPENDED', 'TERMINATED'];

export function EmployeesPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const navigate = useNavigate();
  const { me, can } = useAuth();
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');
  const [status, setStatus] = useState('CURRENT');
  const [branchId, setBranchId] = useState('');
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    const h = setTimeout(() => setDebounced(q.trim()), 250);
    return () => clearTimeout(h);
  }, [q]);
  const params = new URLSearchParams(Object.entries({ q: debounced, status, branchId }).filter(([, v]) => v) as [string, string][]);
  const list = useQuery({ queryKey: ['employees', params.toString()], queryFn: ({ signal }) => api.get<Employee[]>(`/employees?${params}`, signal) });
  const showPay = can('hr.payroll.manage');

  return (
    <div className="mx-auto grid max-w-7xl grid-cols-[minmax(0,1fr)] gap-4">
      <PageHeader
        title={t('employees.title')}
        subtitle={t('employees.subtitle')}
        actions={
          <Button onClick={() => setCreating(true)}>
            <Plus />
            {t('employees.new')}
          </Button>
        }
      />
      <Card>
        <div className="flex flex-wrap items-end gap-3 border-b border-stone-200 p-3">
          <Input className="w-64" autoFocus placeholder={t('common.search')} aria-label={t('common.search')} value={q} onChange={(e) => setQ(e.target.value)} />
          <Select className="w-44" aria-label={t('employees.status')} value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="CURRENT">{t('employees.current')}</option>
            <option value="">{t('employees.allStatuses')}</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {t(`employees.st.${s}`)}
              </option>
            ))}
          </Select>
          {(me?.branches.length ?? 0) > 1 && (
            <Select className="w-48" aria-label={t('employees.branch')} value={branchId} onChange={(e) => setBranchId(e.target.value)}>
              <option value="">{t('common.all')}</option>
              {me?.branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.nameAr}
                </option>
              ))}
            </Select>
          )}
          {!showPay && <span className="ms-auto text-xs text-stone-500">{t('employees.salaryHidden')}</span>}
        </div>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th>{t('employees.code')}</Th>
              <Th>{t('employees.name')}</Th>
              <Th>{t('employees.jobTitle')}</Th>
              <Th>{t('employees.phone')}</Th>
              <Th>{t('employees.branch')}</Th>
              <Th>{t('employees.hireDate')}</Th>
              {showPay && <Th className="text-end">{t('employees.baseSalary')}</Th>}
              <Th>{t('employees.status')}</Th>
            </Tr>
          </thead>
          <tbody>
            {list.data?.map((e) => (
              <LinkRow key={e.id} label={e.name} onOpen={() => navigate(`/employees/${e.id}`)}>
                <Td className="tabular text-stone-500">{e.code}</Td>
                <Td className="font-medium">{e.name}</Td>
                <Td>{e.jobTitle ?? '—'}</Td>
                <Td dir="ltr" className="whitespace-nowrap text-start tabular">
                  {displayPhone(e.phone)}
                </Td>
                <Td>{e.branch.nameAr}</Td>
                <Td className="whitespace-nowrap">{formatDate(e.hireDate, locale)}</Td>
                {showPay && <Td className="text-end tabular">{formatMoney(e.baseSalary, locale)}</Td>}
                <Td>
                  <Badge tone={employeeTone[e.status]}>{t(`employees.st.${e.status}`)}</Badge>
                </Td>
              </LinkRow>
            ))}
          </tbody>
        </Table>
        <ListState
          query={list}
          empty={list.data?.length === 0}
          emptyHint={!debounced ? t('employees.emptyHint') : undefined}
          emptyAction={
            !debounced ? (
              <Button onClick={() => setCreating(true)}>
                <Plus />
                {t('employees.new')}
              </Button>
            ) : undefined
          }
        />
      </Card>
      {creating && <EmployeeDialog onClose={() => setCreating(false)} onSaved={(e) => navigate(`/employees/${e.id}`)} />}
    </div>
  );
}

function EmployeeDialog({ employee, onClose, onSaved }: { employee?: Employee; onClose: () => void; onSaved?: (e: Employee) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { me, can } = useAuth();
  const rules = usePayrollRules();
  const showPay = can('hr.payroll.manage');
  const [f, setF] = useState({
    name: employee?.name ?? '',
    phone: employee?.phone ? displayPhone(employee.phone) : '',
    address: employee?.address ?? '',
    jobTitle: employee?.jobTitle ?? '',
    branchId: employee?.branchId ?? me?.branches[0]?.id ?? '',
    hireDate: employee?.hireDate.slice(0, 10) ?? new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' }),
    baseSalary: employee?.baseSalary ?? (showPay ? '' : '0'),
    dailyHours: employee?.dailyHours ?? '',
    monthlyLeaveDays: employee?.monthlyLeaveDays?.toString() ?? '',
    annualLeaveDays: employee?.annualLeaveDays?.toString() ?? '',
    commissionPercent: employee?.commissionPercent ?? '',
    status: employee?.status ?? 'ACTIVE',
    notes: employee?.notes ?? '',
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = useMutation({
    mutationFn: () => {
      const body = { ...f, monthlyLeaveDays: f.monthlyLeaveDays === '' ? null : Number(f.monthlyLeaveDays), annualLeaveDays: f.annualLeaveDays === '' ? null : Number(f.annualLeaveDays), baseSalary: f.baseSalary || '0' };
      return employee ? api.patch<Employee>(`/employees/${employee.id}`, body) : api.post<Employee>('/employees', body);
    },
    onSuccess: (e) => {
      toast.success(t('employees.saved', { name: e.name }));
      void qc.invalidateQueries({ queryKey: ['employees'] });
      void qc.invalidateQueries({ queryKey: ['employee', e.id] });
      onSaved?.(e);
      onClose();
    },
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{employee ? t('employees.edit') : t('employees.new')}</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Field label={t('employees.name')} error={errors.name}>
            <Input autoFocus required value={f.name} onChange={set('name')} />
          </Field>
          <Field label={t('employees.jobTitle')} error={errors.jobTitle}>
            <Input value={f.jobTitle} onChange={set('jobTitle')} />
          </Field>
          <Field label={t('employees.phone')} error={errors.phone}>
            <Input dir="ltr" inputMode="tel" value={f.phone} onChange={set('phone')} />
          </Field>
          <Field label={t('employees.branch')} error={errors.branchId}>
            <Select value={f.branchId} onChange={set('branchId')}>
              {me?.branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.nameAr}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t('employees.hireDate')} error={errors.hireDate}>
            <Input type="date" dir="ltr" required value={f.hireDate} onChange={set('hireDate')} />
          </Field>
          <Field label={t('employees.status')} error={errors.status}>
            <Select value={f.status} onChange={set('status')}>
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {t(`employees.st.${s}`)}
                </option>
              ))}
            </Select>
          </Field>
          {showPay && (
            <>
              <Field label={t('employees.baseSalary')} error={errors.baseSalary}>
                <Input dir="ltr" inputMode="decimal" required value={f.baseSalary} onChange={set('baseSalary')} />
              </Field>
              <Field label={t('employees.commissionPercent')} error={errors.commissionPercent} hint={t('employees.commissionHint')}>
                <Input dir="ltr" inputMode="decimal" value={f.commissionPercent} onChange={set('commissionPercent')} />
              </Field>
              <Field label={t('employees.dailyHours')} error={errors.dailyHours} hint={t('employees.dailyHoursHint', { n: rules.data?.dailyHours ?? 12 })}>
                <Input dir="ltr" inputMode="decimal" value={f.dailyHours} onChange={set('dailyHours')} />
              </Field>
              <Field label={t('employees.monthlyLeaveDays')} error={errors.monthlyLeaveDays} hint={t('employees.leaveHint', { n: rules.data?.monthlyLeaveDays ?? 4 })}>
                <Input dir="ltr" inputMode="numeric" value={f.monthlyLeaveDays} onChange={set('monthlyLeaveDays')} />
              </Field>
              <Field label={t('employees.annualLeaveDays')} error={errors.annualLeaveDays} hint={t('employees.annualLeaveHint', { n: rules.data?.annualLeaveDays ?? 21 })}>
                <Input dir="ltr" inputMode="numeric" value={f.annualLeaveDays} onChange={set('annualLeaveDays')} />
              </Field>
            </>
          )}
          <div className="sm:col-span-2">
            <Field label={t('employees.address')} error={errors.address}>
              <Input value={f.address} onChange={set('address')} />
            </Field>
          </div>
          <div className="sm:col-span-2">
            <Field label={t('employees.notes')} error={errors.notes}>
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

export function EmployeeDetailPage() {
  const { id } = useParams();
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const { can } = useAuth();
  const [editing, setEditing] = useState(false);
  const [month, setMonth] = useState(thisMonth());
  const emp = useQuery({ queryKey: ['employee', id], queryFn: ({ signal }) => api.get<Employee>(`/employees/${id}`, signal) });
  const leave = useQuery({ queryKey: ['employee-leave', id], queryFn: ({ signal }) => api.get<{ year: number; entitlement: number; taken: number; remaining: number }>(`/employees/${id}/leave`, signal) });
  const att = useQuery({
    queryKey: ['attendance', 'employee', id, month],
    queryFn: ({ signal }) => api.get<{ records: AttendanceRecord[]; summary: { present: number; absent: number; leave: number; holiday: number; annualLeave: number; lateMinutes: number; overtimeMinutes: number } }>(`/attendance?employeeId=${id}&month=${month}`, signal),
  });
  const e = emp.data;
  if (!e) return <ListState query={emp} empty={false} />;
  const row = (label: string, value: React.ReactNode) => (
    <div className="flex justify-between gap-3 border-b border-stone-100 py-2 last:border-0">
      <span className="text-stone-500">{label}</span>
      <span className="text-end font-medium">{value}</span>
    </div>
  );
  return (
    <div className="mx-auto grid max-w-7xl grid-cols-[minmax(0,1fr)] gap-4">
      <Link to="/employees" className="flex w-fit items-center gap-1 text-sm text-stone-500 hover:text-ink">
        <ArrowRight className="size-4 ltr:rotate-180" />
        {t('employees.title')}
      </Link>
      <PageHeader
        title={`${e.name}`}
        subtitle={`${t('employees.code')} ${e.code} · ${e.jobTitle ?? ''} · ${e.branch.nameAr}`}
        actions={
          <Button variant="outline" onClick={() => setEditing(true)}>
            <Pencil />
            {t('common.edit')}
          </Button>
        }
      />
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="grid content-start gap-4">
          <Card>
            <CardHeader className="flex-row flex-wrap items-center justify-between gap-3">
              <CardTitle>{t('employees.monthAttendance')}</CardTitle>
              <Input type="month" dir="ltr" className="w-44" aria-label={t('payroll.month')} value={month} onChange={(ev) => ev.target.value && setMonth(ev.target.value)} />
            </CardHeader>
            {att.data && (
              <p className="px-5 pb-3 text-sm text-stone-600">
                {t('attendance.summary', { present: att.data.summary.present, absent: att.data.summary.absent, leave: att.data.summary.leave, late: att.data.summary.lateMinutes, overtime: att.data.summary.overtimeMinutes })}
              </p>
            )}
            <Table>
              <thead>
                <Tr className="hover:bg-transparent">
                  <Th>{t('attendance.date')}</Th>
                  <Th>{t('attendance.status')}</Th>
                  <Th>{t('attendance.checkIn')}</Th>
                  <Th>{t('attendance.checkOut')}</Th>
                  <Th>{t('attendance.late')}</Th>
                  <Th>{t('attendance.overtime')}</Th>
                  <Th>{t('attendance.note')}</Th>
                </Tr>
              </thead>
              <tbody>
                {att.data?.records.map((r) => (
                  <Tr key={r.id}>
                    <Td className="whitespace-nowrap">{formatDate(r.workDate, locale)}</Td>
                    <Td>
                      <Badge tone={attendanceTone[r.status]}>{t(`attendance.st.${r.status}`)}</Badge>
                    </Td>
                    <Td dir="ltr" className="text-start tabular">
                      {r.checkIn ?? '—'}
                    </Td>
                    <Td dir="ltr" className="text-start tabular">
                      {r.checkOut ?? '—'}
                    </Td>
                    <Td className={r.lateMinutes ? 'tabular text-amber-700' : 'tabular text-stone-400'}>{r.lateMinutes}</Td>
                    <Td className={r.overtimeMinutes ? 'tabular text-olive' : 'tabular text-stone-400'}>{r.overtimeMinutes}</Td>
                    <Td className="text-stone-500">{r.note ?? ''}</Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
            <ListState query={att} empty={att.data?.records.length === 0} emptyHint={monthLabel(month, locale)} />
          </Card>
          {can('hr.payroll.manage') && (
            <Card>
              <CardHeader>
                <CardTitle>{t('employees.adjustments')}</CardTitle>
              </CardHeader>
              <AdjustmentsTable employeeId={e.id} />
            </Card>
          )}
        </div>
        <Card className="h-fit">
          <CardHeader>
            <CardTitle>{t('employees.info')}</CardTitle>
          </CardHeader>
          <CardContent className="text-sm">
            {row(t('employees.status'), <Badge tone={employeeTone[e.status]}>{t(`employees.st.${e.status}`)}</Badge>)}
            {row(t('employees.phone'), <span dir="ltr">{displayPhone(e.phone)}</span>)}
            {row(t('employees.hireDate'), formatDate(e.hireDate, locale))}
            {e.baseSalary !== null && row(t('employees.baseSalary'), <span className="tabular">{formatMoney(e.baseSalary, locale)}</span>)}
            {e.baseSalary !== null && row(t('employees.dailyHours'), e.dailyHours ?? '—')}
            {e.baseSalary !== null && row(t('employees.monthlyLeaveDays'), e.monthlyLeaveDays ?? '—')}
            {leave.data && row(t('employees.annualLeave', { year: leave.data.year }), <span className="tabular">{t('employees.annualLeaveValue', { remaining: leave.data.remaining, entitlement: leave.data.entitlement, taken: leave.data.taken })}</span>)}
            {e.baseSalary !== null && row(t('employees.commissionPercent'), e.commissionPercent ? `${e.commissionPercent}%` : '—')}
            {row(t('employees.linkedUser'), e.user ? e.user.username : <span className="text-stone-400">{t('employees.noUser')}</span>)}
            {e.address && row(t('employees.address'), e.address)}
            {e.notes && <p className="mt-2 whitespace-pre-wrap text-stone-600">{e.notes}</p>}
          </CardContent>
        </Card>
      </div>
      {editing && <EmployeeDialog employee={e} onClose={() => setEditing(false)} />}
    </div>
  );
}
