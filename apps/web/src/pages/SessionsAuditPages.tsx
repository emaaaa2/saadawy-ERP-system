import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ShieldCheck } from 'lucide-react';
import { Fragment, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api, type AuditRow, type SessionRow } from '@/api';
import { errorToast } from '@/auth/auth';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Card, Input, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { formatDateTime, type Locale } from '@/i18n';
import { SessionsTable } from './UsersPage';

export function MySessionsPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const sessions = useQuery({ queryKey: ['my-sessions'], queryFn: ({ signal }) => api.get<SessionRow[]>('/sessions/mine', signal) });
  const revoke = useMutation({
    mutationFn: (id: string) => api.delete(`/sessions/${id}`),
    onSuccess: () => {
      toast.success(t('sessions.revoked'));
      void qc.invalidateQueries({ queryKey: ['my-sessions'] });
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader title={t('sessions.title')} subtitle={t('sessions.subtitle')} />
      <Card>
        <SessionsTable rows={sessions.data ?? []} loading={sessions.isPending} onRevoke={(id) => revoke.mutate(id)} />
      </Card>
    </div>
  );
}

interface AuditPage {
  total: number;
  page: number;
  pageSize: number;
  items: AuditRow[];
}

export function AuditPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const [page, setPage] = useState(1);
  const [action, setAction] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const pageSize = 50;

  const logs = useQuery({
    queryKey: ['audit', page, action],
    queryFn: ({ signal }) =>
      api.get<AuditPage>(`/audit-logs?page=${page}&pageSize=${pageSize}${action ? `&action=${encodeURIComponent(action)}` : ''}`, signal),
  });

  const verify = useMutation({
    mutationFn: () => api.get<{ checked: number; brokenAtId: string | null }>('/audit-logs/verify'),
    onSuccess: (r) =>
      r.brokenAtId ? toast.error(t('audit.broken', { id: r.brokenAtId })) : toast.success(t('audit.intact', { count: r.checked })),
    onError: (e) => errorToast(e, t('common.error')),
  });

  const pages = Math.max(1, Math.ceil((logs.data?.total ?? 0) / pageSize));
  const label = (a: string) => (i18n.exists(`actions.${a}`) ? t(`actions.${a}` as never) : a);

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader
        title={t('audit.title')}
        subtitle={t('audit.subtitle')}
        actions={
          <Button variant="outline" onClick={() => verify.mutate()} disabled={verify.isPending}>
            <ShieldCheck />
            {t('audit.verify')}
          </Button>
        }
      />
      <Card>
        <div className="flex flex-wrap items-center gap-3 border-b border-stone-200 p-3">
          <Input
            className="max-w-xs"
            dir="ltr"
            placeholder={`${t('audit.filterAction')} (user., auth., role.)`}
            value={action}
            onChange={(e) => {
              setAction(e.target.value);
              setPage(1);
            }}
          />
          <span className="text-sm text-stone-500">{t('common.total', { count: logs.data?.total ?? 0 })}</span>
        </div>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th>{t('audit.time')}</Th>
              <Th>{t('audit.user')}</Th>
              <Th>{t('audit.action')}</Th>
              <Th>{t('audit.entity')}</Th>
              <Th>{t('sessions.ip')}</Th>
            </Tr>
          </thead>
          <tbody>
            {logs.data?.items.map((r) => (
              <Fragment key={r.id}>
                <Tr className="cursor-pointer" onClick={() => setOpen(open === r.id ? null : r.id)}>
                  <Td className="whitespace-nowrap tabular">{formatDateTime(r.occurredAt, locale)}</Td>
                  <Td>{r.user?.displayName ?? t('audit.system')}</Td>
                  <Td className="font-medium">{label(r.action)}</Td>
                  <Td className="text-stone-500">{r.entityType}</Td>
                  <Td dir="ltr" className="text-start tabular text-stone-500">{r.ip ?? '—'}</Td>
                </Tr>
                {open === r.id && (
                  <tr className="bg-tint/20">
                    <td colSpan={5} className="p-3">
                      <div className="grid gap-3 md:grid-cols-2">
                        {(['before', 'after'] as const).map((k) => (
                          <div key={k}>
                            <p className="mb-1 text-xs font-semibold text-gold">{t(`audit.${k}`)}</p>
                            <pre dir="ltr" className="max-h-64 overflow-auto rounded-md bg-surface p-2 text-start text-xs">
                              {r[k] ? JSON.stringify(r[k], null, 2) : '—'}
                            </pre>
                          </div>
                        ))}
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </Table>
        <div className="flex items-center justify-between border-t border-stone-200 p-3 text-sm">
          <span className="text-stone-500">{t('common.page', { page, pages })}</span>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
              {t('common.previous')}
            </Button>
            <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>
              {t('common.next')}
            </Button>
          </div>
        </div>
      </Card>
    </div>
  );
}
