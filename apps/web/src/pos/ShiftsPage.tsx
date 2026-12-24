import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Lock } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api, boundDevice } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import type { Page } from '@/catalog/types';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, CardHeader, CardTitle, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { formatDateTime, type Locale } from '@/i18n';
import { formatMoney } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { ShiftSummary } from './types';

interface ShiftRow {
  id: string;
  number: string;
  status: 'OPEN' | 'CLOSING' | 'CLOSED';
  openedAt: string;
  closedAt: string | null;
  approvedAt: string | null;
  difference: string | null;
  countedCash: string | null;
  expectedCash: string | null;
  openedByName: string | null;
  device: { code: string; name: string };
}

const diffClass = (d: string | null) => (!d || Number(d) === 0 ? '' : Number(d) < 0 ? 'text-red-700' : 'text-sage');

export function ShiftsPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const { can } = useAuth();
  const [status, setStatus] = useState('');
  const [closing, setClosing] = useState<ShiftSummary | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  const device = boundDevice();
  const current = useQuery({
    queryKey: ['pos-current', device],
    queryFn: ({ signal }) => api.get<{ device: { code: string; name: string }; shift: ShiftSummary | null }>('/shifts/current', signal),
    enabled: !!device,
    retry: false,
  });
  const list = useQuery({ queryKey: ['shifts', status], queryFn: ({ signal }) => api.get<Page<ShiftRow>>(`/shifts?pageSize=50${status ? `&status=${status}` : ''}`, signal) });
  const approve = useMutation({
    mutationFn: (id: string) => api.post(`/shifts/${id}/approve`),
    onSuccess: () => {
      toast.success(t('common.saved'));
      void qc.invalidateQueries({ queryKey: ['shifts'] });
    },
    onError: (e) => errorToast(e, t('common.error')),
  });

  return (
    <div className="mx-auto grid max-w-6xl gap-4">
      <PageHeader title={t('shifts.title')} subtitle={t('shifts.subtitle')} />
      {device && (
        <Card>
          <CardHeader className="flex-row items-center justify-between">
            <CardTitle>
              {t('shifts.current')} — {current.data?.device.code} {current.data?.device.name}
            </CardTitle>
            {current.data?.shift && (
              <Button variant="destructive" onClick={() => setClosing(current.data!.shift)}>
                <Lock />
                {t('pos.closeShift')}
              </Button>
            )}
          </CardHeader>
          <CardContent>{current.data?.shift ? <ShiftFigures s={current.data.shift} /> : <p className="text-sm text-stone-500">{t('shifts.none')}</p>}</CardContent>
        </Card>
      )}
      <Card>
        <div className="flex items-center gap-2 border-b border-stone-200 p-3">
          <Select className="max-w-xs" value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">{t('shifts.all')}</option>
            <option value="OPEN">{t('shifts.OPEN')}</option>
            <option value="CLOSED">{t('shifts.CLOSED')}</option>
            <option value="PENDING_APPROVAL">{t('shifts.pendingApproval')}</option>
          </Select>
        </div>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th>{t('shifts.number')}</Th>
              <Th>{t('shifts.device')}</Th>
              <Th>{t('shifts.openedBy')}</Th>
              <Th>{t('shifts.openedAt')}</Th>
              <Th>{t('shifts.closedAt')}</Th>
              <Th>{t('shifts.expected')}</Th>
              <Th>{t('shifts.counted')}</Th>
              <Th>{t('shifts.difference')}</Th>
              <Th>{t('shifts.status')}</Th>
            </Tr>
          </thead>
          <tbody>
            {list.data?.items.map((s) => (
              <Tr key={s.id} className="cursor-pointer" onClick={() => setViewing(s.id)}>
                <Td dir="ltr" className="text-start font-medium tabular">{s.number}</Td>
                <Td>{s.device.code}</Td>
                <Td>{s.openedByName}</Td>
                <Td className="whitespace-nowrap tabular">{formatDateTime(s.openedAt, locale)}</Td>
                <Td className="whitespace-nowrap tabular">{s.closedAt ? formatDateTime(s.closedAt, locale) : '—'}</Td>
                <Td className="tabular">{s.expectedCash ? formatMoney(s.expectedCash, locale) : '—'}</Td>
                <Td className="tabular">{s.countedCash ? formatMoney(s.countedCash, locale) : '—'}</Td>
                <Td className={cn('font-semibold tabular', diffClass(s.difference))}>{s.difference ? formatMoney(s.difference, locale) : '—'}</Td>
                <Td onClick={(e) => e.stopPropagation()}>
                  {s.status === 'OPEN' ? (
                    <Badge tone="warning">{t('shifts.OPEN')}</Badge>
                  ) : s.approvedAt ? (
                    <Badge tone="success">{t('shifts.approved')}</Badge>
                  ) : can('shifts.approve') ? (
                    <Button size="sm" variant="outline" onClick={() => approve.mutate(s.id)}>
                      <CheckCircle2 />
                      {t('shifts.approve')}
                    </Button>
                  ) : (
                    <Badge>{t('shifts.pendingApproval')}</Badge>
                  )}
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </Card>
      {closing && <CloseShiftDialog shift={closing} onClose={() => setClosing(null)} />}
      {viewing && <ShiftDialog id={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}

function ShiftFigures({ s }: { s: ShiftSummary }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  return (
    <div className="grid gap-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {[
          [t('shifts.invoices'), String(s.sales.invoices)],
          [t('shifts.sales'), formatMoney(s.sales.total, locale)],
          [t('shifts.refunds'), formatMoney(s.refunds.total, locale)],
          [t('shifts.expected'), formatMoney(s.expectedNow, locale)],
        ].map(([k, v]) => (
          <div key={k} className="rounded-lg bg-tint/30 p-3">
            <p className="text-xs text-stone-500">{k}</p>
            <p className="mt-1 text-lg font-semibold tabular">{v}</p>
          </div>
        ))}
      </div>
      {s.byMethod.length > 0 && (
        <div>
          <p className="mb-1 text-sm font-semibold text-gold">{t('shifts.byMethod')}</p>
          <div className="flex flex-wrap gap-2">
            {s.byMethod.map((m) => (
              <Badge key={m.methodId} className="text-sm">
                {locale === 'en' ? m.nameEn : m.nameAr}: {formatMoney(m.total, locale)}
              </Badge>
            ))}
          </div>
        </div>
      )}
      {s.status === 'CLOSED' && s.methods.some((m) => m.counted !== null) && (
        <div>
          <p className="mb-1 text-sm font-semibold text-gold">{t('shifts.methodCount')}</p>
          <Table>
            <thead>
              <Tr className="hover:bg-transparent">
                <Th>{t('shifts.method')}</Th>
                <Th>{t('shifts.expected')}</Th>
                <Th>{t('shifts.counted')}</Th>
                <Th>{t('shifts.difference')}</Th>
              </Tr>
            </thead>
            <tbody>
              <Tr>
                <Td>{t('shifts.cash')}</Td>
                <Td className="tabular">{formatMoney(s.expectedCash, locale)}</Td>
                <Td className="tabular">{formatMoney(s.countedCash, locale)}</Td>
                <Td className={cn('font-semibold tabular', diffClass(s.difference))}>{formatMoney(s.difference, locale)}</Td>
              </Tr>
              {s.methods.map((m) => (
                <Tr key={m.methodId}>
                  <Td>{locale === 'en' ? m.nameEn : m.nameAr}</Td>
                  <Td className="tabular">{formatMoney(m.expected, locale)}</Td>
                  <Td className="tabular">{m.counted === null ? '—' : formatMoney(m.counted, locale)}</Td>
                  <Td className={cn('font-semibold tabular', diffClass(m.difference))}>{m.difference === null ? '—' : formatMoney(m.difference, locale)}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
      <p className="text-xs text-stone-500">
        {s.number} · {t('shifts.openedBy')}: {s.openedByName} · {formatDateTime(s.openedAt, locale)}
      </p>
    </div>
  );
}

function CloseShiftDialog({ shift, onClose }: { shift: ShiftSummary; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const [counted, setCounted] = useState('');
  const [notes, setNotes] = useState('');
  // One count per wallet / InstaPay / card machine, read off the phone or the machine's end-of-day slip.
  const [methodCounts, setMethodCounts] = useState<Record<string, string>>({});
  const diff = counted ? Number(counted) - Number(shift.expectedNow ?? 0) : null;
  const allCounted = counted !== '' && shift.methods.every((m) => (methodCounts[m.methodId] ?? '') !== '');
  const close = useMutation({
    mutationFn: () =>
      api.post<ShiftSummary>(`/shifts/${shift.id}/close`, {
        countedCash: counted,
        notes: notes || null,
        methodCounts: shift.methods.map((m) => ({ methodId: m.methodId, counted: methodCounts[m.methodId] })),
      }),
    onSuccess: (s) => {
      toast.success(t('shifts.closed_ok', { diff: formatMoney(s.difference, locale) }));
      for (const k of ['pos-current', 'shifts', 'financial-accounts']) void qc.invalidateQueries({ queryKey: [k] });
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('shifts.closeTitle', { number: shift.number })}</DialogTitle>
          <DialogDescription>{t('shifts.closeHint')}</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            close.mutate();
          }}
        >
          <Field label={t('pos.countedCash')}>
            <Input dir="ltr" inputMode="decimal" autoFocus className="h-12 text-lg" value={counted} onChange={(e) => setCounted(e.target.value)} required />
          </Field>
          {diff !== null && (
            <p className={cn('rounded-md bg-tint/30 p-2 text-sm font-semibold', diffClass(String(diff)))}>
              {t('shifts.difference')}: {formatMoney(diff, locale)} {diff < 0 ? `(${t('shifts.shortage')})` : diff > 0 ? `(${t('shifts.overage')})` : ''}
            </p>
          )}
          {shift.methods.length > 0 && (
            <div className="grid gap-2 rounded-md border border-stone-200 p-3">
              <p className="text-sm font-semibold">{t('shifts.methodCount')}</p>
              <p className="text-xs text-stone-500">{t('shifts.methodCountHint')}</p>
              {shift.methods.map((m) => {
                const v = methodCounts[m.methodId] ?? '';
                const d = v === '' ? null : Number(v) - Number(m.expected);
                return (
                  <div key={m.methodId} className="grid grid-cols-[1fr_8rem] items-center gap-2">
                    <div className="text-sm">
                      {locale === 'en' ? m.nameEn : m.nameAr}
                      <div className="text-xs text-stone-500">
                        {t('shifts.expected')}: <span className="tabular">{formatMoney(m.expected, locale)}</span>
                        {d !== null && d !== 0 && <span className={cn('ms-2 font-semibold', diffClass(String(d)))}>{formatMoney(d, locale)}</span>}
                      </div>
                    </div>
                    <Input
                      dir="ltr"
                      inputMode="decimal"
                      aria-label={locale === 'en' ? m.nameEn : m.nameAr}
                      value={v}
                      onChange={(e) => setMethodCounts((c) => ({ ...c, [m.methodId]: e.target.value }))}
                      required
                    />
                  </div>
                );
              })}
            </div>
          )}
          <Field label={t('pos.notes')}>
            <Input value={notes} onChange={(e) => setNotes(e.target.value)} />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" variant="destructive" disabled={close.isPending || !allCounted}>
              {t('pos.closeShift')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ShiftDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const q = useQuery({ queryKey: ['shift', id], queryFn: ({ signal }) => api.get<ShiftSummary>(`/shifts/${id}`, signal) });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{q.data?.number}</DialogTitle>
        </DialogHeader>
        {q.data && <ShiftFigures s={q.data} />}
      </DialogContent>
    </Dialog>
  );
}
