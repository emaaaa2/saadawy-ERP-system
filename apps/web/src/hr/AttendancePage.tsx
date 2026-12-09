import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCheck, Download, Lock, Save, Trash2, Upload } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { ListState } from '@/components/ui/states';
import { cn } from '@/lib/utils';
import { type AttendanceRecord, type AttendanceStatus, attendanceTone, cairoToday, type EmployeeStatus, uploadFile, usePayrollRules } from './types';

interface DayRow {
  employee: { id: string; code: number; name: string; jobTitle: string | null; status: EmployeeStatus };
  record: AttendanceRecord | null;
}
interface Draft {
  status: AttendanceStatus | '';
  checkIn: string;
  checkOut: string;
  lateMinutes: string;
  overtimeMinutes: string;
  note: string;
}
const STATUSES: AttendanceStatus[] = ['PRESENT', 'ABSENT', 'LEAVE', 'ANNUAL_LEAVE', 'HOLIDAY'];
const fromRecord = (r: AttendanceRecord | null): Draft =>
  r
    ? { status: r.status, checkIn: r.checkIn ?? '', checkOut: r.checkOut ?? '', lateMinutes: r.lateMinutes ? String(r.lateMinutes) : '', overtimeMinutes: r.overtimeMinutes ? String(r.overtimeMinutes) : '', note: r.note ?? '' }
    : { status: '', checkIn: '', checkOut: '', lateMinutes: '', overtimeMinutes: '', note: '' };
const same = (a: Draft, b: Draft) => (Object.keys(a) as (keyof Draft)[]).every((k) => a[k] === b[k]);

export function AttendancePage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { me } = useAuth();
  const rules = usePayrollRules();
  const [date, setDate] = useState(cairoToday());
  const [branchId, setBranchId] = useState(me?.branches[0]?.id ?? '');
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [importing, setImporting] = useState(false);
  const day = useQuery({
    queryKey: ['attendance', 'day', date, branchId],
    enabled: !!branchId && !!date,
    queryFn: ({ signal }) => api.get<{ closed: boolean; rows: DayRow[] }>(`/attendance?date=${date}&branchId=${branchId}`, signal),
  });
  useEffect(() => setDrafts({}), [date, branchId]);
  const rows = day.data?.rows ?? [];
  const draftOf = (r: DayRow) => drafts[r.employee.id] ?? fromRecord(r.record);
  const changed = useMemo(() => rows.filter((r) => drafts[r.employee.id] && !same(drafts[r.employee.id]!, fromRecord(r.record)) && drafts[r.employee.id]!.status), [rows, drafts]);
  const edit = (id: string, base: Draft, patch: Partial<Draft>) => setDrafts((d) => ({ ...d, [id]: { ...(d[id] ?? base), ...patch } }));
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['attendance'] });
    void qc.invalidateQueries({ queryKey: ['employee-leave'] });
  };

  const saveAll = useMutation({
    mutationFn: async () => {
      for (const r of changed) {
        const d = drafts[r.employee.id]!;
        await api.put('/attendance', {
          employeeId: r.employee.id,
          workDate: date,
          status: d.status,
          checkIn: d.checkIn || null,
          checkOut: d.checkOut || null,
          lateMinutes: d.lateMinutes === '' ? null : Number(d.lateMinutes),
          overtimeMinutes: d.overtimeMinutes === '' ? null : Number(d.overtimeMinutes),
          note: d.note || null,
        });
      }
      return changed.length;
    },
    onSuccess: (n) => {
      toast.success(t('attendance.savedN', { n }));
      setDrafts({});
      refresh();
    },
    onError: (e) => {
      errorToast(e, t('common.error'));
      refresh();
    },
  });
  const clear = useMutation({
    mutationFn: (id: string) => api.delete(`/attendance/${id}`),
    onSuccess: () => refresh(),
    onError: (e) => errorToast(e, t('common.error')),
  });
  const allPresent = () =>
    setDrafts((d) => {
      const next = { ...d };
      for (const r of rows) if (!r.record && !d[r.employee.id]?.status && r.employee.status === 'ACTIVE') next[r.employee.id] = { ...fromRecord(null), status: 'PRESENT' };
      return next;
    });
  const closed = !!day.data?.closed;

  return (
    <div className="mx-auto grid max-w-7xl grid-cols-[minmax(0,1fr)] gap-4">
      <PageHeader
        title={t('attendance.title')}
        subtitle={t('attendance.subtitle')}
        actions={
          <Button variant="outline" onClick={() => setImporting(true)}>
            <Upload />
            {t('attendance.import')}
          </Button>
        }
      />
      <Card>
        <div className="flex flex-wrap items-end gap-3 border-b border-stone-200 p-3">
          <label className="grid gap-1 text-xs text-stone-500">
            {t('attendance.date')}
            <Input type="date" dir="ltr" className="w-44" value={date} max={cairoToday()} onChange={(e) => e.target.value && setDate(e.target.value)} />
          </label>
          {(me?.branches.length ?? 0) > 1 && (
            <label className="grid gap-1 text-xs text-stone-500">
              {t('attendance.branch')}
              <Select className="w-48" value={branchId} onChange={(e) => setBranchId(e.target.value)}>
                {me?.branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.nameAr}
                  </option>
                ))}
              </Select>
            </label>
          )}
          {!closed && (
            <Button variant="outline" onClick={allPresent} disabled={!rows.length}>
              <CheckCheck />
              {t('attendance.allPresent')}
            </Button>
          )}
          <div className="ms-auto flex items-center gap-3">
            {closed ? (
              <span className="flex items-center gap-1.5 text-sm text-amber-700">
                <Lock className="size-4" />
                {t('attendance.closed')}
              </span>
            ) : (
              <Button onClick={() => saveAll.mutate()} disabled={!changed.length || saveAll.isPending}>
                <Save />
                {t('attendance.saveAll')} {changed.length > 0 && `(${changed.length})`}
              </Button>
            )}
          </div>
        </div>
        <p className="border-b border-stone-100 px-4 py-2 text-xs text-stone-500">{t('attendance.autoHint', { start: rules.data?.workStart ?? '10:00' })}</p>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th>{t('attendance.employee')}</Th>
              <Th>{t('attendance.status')}</Th>
              <Th>{t('attendance.checkIn')}</Th>
              <Th>{t('attendance.checkOut')}</Th>
              <Th>{t('attendance.late')}</Th>
              <Th>{t('attendance.overtime')}</Th>
              <Th>{t('attendance.note')}</Th>
              <Th />
            </Tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const d = draftOf(r);
              const base = fromRecord(r.record);
              const dirty = !same(d, base);
              const present = d.status === 'PRESENT';
              return (
                <Tr key={r.employee.id} className={cn(dirty && 'bg-champagne/20')}>
                  <Td>
                    <Link to={`/employees/${r.employee.id}`} className="font-medium hover:underline">
                      {r.employee.name}
                    </Link>
                    <div className="text-xs text-stone-500">
                      {r.employee.code} {r.employee.jobTitle ? `· ${r.employee.jobTitle}` : ''}
                    </div>
                  </Td>
                  <Td>
                    {closed ? (
                      r.record ? <Badge tone={attendanceTone[r.record.status]}>{t(`attendance.st.${r.record.status}`)}</Badge> : <span className="text-stone-400">{t('attendance.notRecorded')}</span>
                    ) : (
                      <Select className="w-32" aria-label={`${t('attendance.status')} — ${r.employee.name}`} value={d.status} onChange={(e) => edit(r.employee.id, base, { status: e.target.value as AttendanceStatus })}>
                        <option value="">{t('attendance.notRecorded')}</option>
                        {STATUSES.map((s) => (
                          <option key={s} value={s}>
                            {t(`attendance.st.${s}`)}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Td>
                  {(['checkIn', 'checkOut'] as const).map((k) => (
                    <Td key={k}>
                      <Input type="time" dir="ltr" className="w-28" aria-label={`${t(`attendance.${k}`)} — ${r.employee.name}`} disabled={closed || !present} value={present ? d[k] : ''} onChange={(e) => edit(r.employee.id, base, { [k]: e.target.value })} />
                    </Td>
                  ))}
                  {(['lateMinutes', 'overtimeMinutes'] as const).map((k) => (
                    <Td key={k}>
                      <Input
                        dir="ltr"
                        inputMode="numeric"
                        className="w-20"
                        placeholder={t('attendance.auto')}
                        aria-label={`${t(k === 'lateMinutes' ? 'attendance.late' : 'attendance.overtime')} — ${r.employee.name}`}
                        disabled={closed || !present}
                        value={present ? d[k] : ''}
                        onChange={(e) => edit(r.employee.id, base, { [k]: e.target.value.replace(/\D/g, '') })}
                      />
                    </Td>
                  ))}
                  <Td>
                    <Input className="w-36" aria-label={`${t('attendance.note')} — ${r.employee.name}`} disabled={closed || !d.status} value={d.note} onChange={(e) => edit(r.employee.id, base, { note: e.target.value })} />
                  </Td>
                  <Td>
                    {r.record && !closed && (
                      <Button size="icon" variant="ghost" title={t('attendance.clear')} aria-label={`${t('attendance.clear')} — ${r.employee.name}`} onClick={() => clear.mutate(r.record!.id)}>
                        <Trash2 />
                      </Button>
                    )}
                  </Td>
                </Tr>
              );
            })}
          </tbody>
        </Table>
        <ListState query={day} empty={rows.length === 0} emptyHint={t('employees.emptyHint')} emptyAction={<Link to="/employees" className="text-sm underline">{t('employees.title')}</Link>} />
      </Card>
      {importing && <ImportAttendanceDialog onClose={() => setImporting(false)} onDone={refresh} />}
    </div>
  );
}

interface ImportResult {
  rows: number;
  valid: number;
  saved: number;
  issues: { row: number; message: string }[];
}

function ImportAttendanceDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ImportResult | null>(null);
  const check = useMutation({ mutationFn: () => uploadFile<ImportResult>('/attendance/import', file!), onSuccess: setPreview, onError: (e) => errorToast(e, t('common.error')) });
  const commit = useMutation({
    mutationFn: () => uploadFile<ImportResult>('/attendance/import?commit=1', file!),
    onSuccess: (r) => {
      if (r.issues.length) return setPreview(r);
      toast.success(t('attendance.savedN', { n: r.saved }));
      onDone();
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  const template = () => {
    const csv = '﻿كود الموظف,التاريخ,الحالة,الحضور,الانصراف,دقائق التأخير,دقائق الإضافي,ملاحظة\n1,2026-11-30,حاضر,10:00,22:00,,,\n2,2026-11-30,غائب,,,,,\n';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    a.download = 'attendance-template.csv';
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t('attendance.importTitle')}</DialogTitle>
          <DialogDescription>{t('attendance.importHint')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-3">
          <Input
            type="file"
            accept=".xlsx,.csv"
            className="max-w-sm"
            onChange={(e) => {
              setFile(e.target.files?.[0] ?? null);
              setPreview(null);
            }}
          />
          <Button variant="ghost" size="sm" onClick={template}>
            <Download />
            {t('attendance.template')}
          </Button>
        </div>
        {preview && (
          <div className="grid gap-2 text-sm">
            <div className="flex gap-4">
              <span>
                {t('attendance.rows')}: <b className="tabular">{preview.rows}</b>
              </span>
              <span>
                {t('attendance.valid')}: <b className="tabular">{preview.valid}</b>
              </span>
              <span className={preview.issues.length ? 'text-red-700' : ''}>
                {t('attendance.issues')}: <b className="tabular">{preview.issues.length}</b>
              </span>
            </div>
            {preview.issues.length > 0 ? (
              <div className="max-h-60 overflow-y-auto rounded-md border border-red-200 bg-red-50 p-2 dark:bg-red-950/30" role="alert">
                {preview.issues.map((i, n) => (
                  <div key={n}>
                    {t('attendance.row')} <span className="tabular">{i.row}</span>: {i.message}
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-olive">{t('attendance.noIssues')}</p>
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          {preview && !preview.issues.length ? (
            <Button onClick={() => commit.mutate()} disabled={commit.isPending}>
              {t('attendance.commit', { n: preview.valid })}
            </Button>
          ) : (
            <Button onClick={() => check.mutate()} disabled={!file || check.isPending}>
              {t('attendance.check')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
