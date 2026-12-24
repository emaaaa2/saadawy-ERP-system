import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertOctagon, CloudOff, RefreshCw, RotateCcw, Upload } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import { PageHeader, StatusDot } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle, Checkbox, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { ListState } from '@/components/ui/states';
import { formatDateTime, type Locale } from '@/i18n';
import { formatMoney } from '@/lib/format';

interface Switches {
  enabled: boolean;
  pushStock: boolean;
  pushPrices: boolean;
  pullOrders: boolean;
  pushOrderStatus: boolean;
  vouchers: boolean;
}
interface Status {
  configured: boolean;
  adapter: string | null;
  switches: Switches;
  active: boolean;
  online: boolean | null;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  ordersSince: string | null;
  queue: { pending: number; retrying: number; dead: number; sent: number; oldestPendingAt: string | null };
  conflicts: number;
}
interface QueueEvent {
  id: string;
  topic: string;
  status: string;
  attempts: number;
  lastError: string | null;
  nextAttemptAt: string;
  createdAt: string;
}
interface Conflicts {
  orders: { id: string; number: string; externalOrderId: string | null; customerName: string; grandTotal: string; prepaid: string; createdAt: string; reason: string | null }[];
  events: { id: string; externalId: string; status: string; error: string | null; receivedAt: string; customerName: string; total: number; items: string[] }[];
}

export function SyncPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const { can } = useAuth();
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ['sync', 'status'], queryFn: ({ signal }) => api.get<Status>('/sync/status', signal), refetchInterval: 10_000 });
  const conflicts = useQuery({ queryKey: ['sync', 'conflicts'], queryFn: ({ signal }) => api.get<Conflicts>('/sync/conflicts', signal), refetchInterval: 30_000 });
  const events = useQuery({ queryKey: ['sync', 'events'], queryFn: ({ signal }) => api.get<QueueEvent[]>('/sync/events?limit=50', signal), refetchInterval: 10_000 });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['sync'] });
  const onError = (e: unknown) => errorToast(e, t('common.error'));

  const run = useMutation({
    mutationFn: () => api.post<{ online?: boolean; skipped?: string | null; pushed?: { sent: number }; pulled?: { imported: number } }>('/sync/run'),
    onSuccess: (r) => {
      if (r.online === false) toast.warning(t('sync.ranOffline'));
      else if (r.skipped === 'DISABLED') toast.info(t('sync.off'));
      else toast.success(t('sync.ran', { sent: r.pushed?.sent ?? 0, imported: r.pulled?.imported ?? 0 }));
      refresh();
    },
    onError,
  });
  const full = useMutation({ mutationFn: () => api.post<{ queued: number }>('/sync/full'), onSuccess: (r) => (toast.success(t('sync.queued', { n: r.queued })), refresh()), onError });
  const retryDead = useMutation({ mutationFn: () => api.post<{ count: number }>('/sync/events/retry-dead'), onSuccess: (r) => (toast.success(t('sync.retried', { n: r.count })), refresh()), onError });
  const retry = useMutation({ mutationFn: (id: string) => api.post(`/sync/events/${id}/retry`), onSuccess: refresh, onError });
  const reprocess = useMutation({
    mutationFn: (id: string) => api.post<{ status: string }>(`/sync/inbound/${id}/reprocess`),
    onSuccess: (r) => (toast.info(t('sync.reprocessed', { status: r.status })), refresh()),
    onError,
  });
  const ignore = useMutation({ mutationFn: (id: string) => api.post(`/sync/inbound/${id}/ignore`), onSuccess: () => (toast.success(t('sync.ignored')), refresh()), onError });
  const save = useMutation({
    mutationFn: (value: Switches) => api.put('/settings/sync.website', { value }),
    onSuccess: () => (toast.success(t('settings.saved')), refresh()),
    onError,
  });

  const s = status.data;
  const conn = !s ? null : !s.configured ? { ok: false, label: t('sync.notConfigured') } : !s.switches.enabled ? { ok: false, pending: true, label: t('sync.disabled') } : s.online === null ? { ok: false, pending: true, label: t('sync.unknown') } : { ok: s.online, label: s.online ? t('sync.online') : t('sync.offline') };

  return (
    <div className="mx-auto grid max-w-6xl grid-cols-[minmax(0,1fr)] gap-4">
      <PageHeader
        title={t('sync.title')}
        subtitle={t('sync.subtitle')}
        actions={
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => full.mutate()} disabled={full.isPending} title={t('sync.fullHint')}>
              <Upload />
              {t('sync.full')}
            </Button>
            <Button onClick={() => run.mutate()} disabled={run.isPending || !s?.configured}>
              <RefreshCw className={run.isPending ? 'animate-spin' : undefined} />
              {t('sync.runNow')}
            </Button>
          </div>
        }
      />
      <ListState query={status} empty={false}>
        {s && (
          <>
            {!s.configured && (
              <div role="alert" className="flex gap-3 rounded-xl border border-amber-300 bg-champagne/30 p-4 text-sm dark:border-gold/40 dark:bg-gold/10">
                <CloudOff className="mt-0.5 size-5 shrink-0" />
                <div>
                  <div className="font-semibold">{t('sync.notConfigured')}</div>
                  <p className="mt-1 text-stone-600 dark:text-stone-400">{t('sync.notConfiguredHint')}</p>
                </div>
              </div>
            )}
            {s.configured && !s.switches.enabled && <div className="rounded-xl border border-stone-200 bg-tint/40 p-4 text-sm">{t('sync.off')}</div>}

            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Card>
                <CardContent className="grid gap-1 p-4">
                  <span className="text-xs text-stone-500">{t('sync.connection')}</span>
                  <span className="flex items-center gap-2 text-lg font-semibold">
                    {conn && <StatusDot ok={conn.ok} pending={conn.pending} />}
                    {conn?.label}
                  </span>
                  {s.lastError && <span className="line-clamp-2 text-xs text-red-700 dark:text-red-400" title={s.lastError}>{s.lastError}</span>}
                </CardContent>
              </Card>
              <Card>
                <CardContent className="grid gap-1 p-4">
                  <span className="text-xs text-stone-500">{t('sync.lastSuccess')}</span>
                  <span className="text-lg font-semibold">{s.lastSuccessAt ? formatDateTime(s.lastSuccessAt, locale) : t('sync.never')}</span>
                  {s.ordersSince && <span className="text-xs text-stone-500">{t('sync.ordersSince', { at: formatDateTime(s.ordersSince, locale) })}</span>}
                </CardContent>
              </Card>
              <Card>
                <CardContent className="grid gap-1 p-4">
                  <span className="text-xs text-stone-500">{t('sync.queue')}</span>
                  <span className="text-lg font-semibold tabular-nums">{s.queue.pending}</span>
                  <span className="text-xs text-stone-500">
                    {s.queue.oldestPendingAt ? t('sync.oldest', { at: formatDateTime(s.queue.oldestPendingAt, locale) }) : t('sync.queueEmpty')}
                    {s.queue.retrying > 0 && ` · ${t('sync.retrying', { n: s.queue.retrying })}`}
                  </span>
                </CardContent>
              </Card>
              <Card className={s.queue.dead || s.conflicts ? 'border-red-300 dark:border-red-900' : undefined}>
                <CardContent className="grid gap-1 p-4">
                  <span className="text-xs text-stone-500">
                    {t('sync.dead')} / {t('sync.conflicts')}
                  </span>
                  <span className="flex items-center gap-2 text-lg font-semibold tabular-nums">
                    {(s.queue.dead > 0 || s.conflicts > 0) && <AlertOctagon className="size-4 text-red-700 dark:text-red-400" aria-hidden />}
                    {s.queue.dead} / {s.conflicts}
                  </span>
                  {s.queue.dead > 0 && (
                    <Button size="sm" variant="outline" className="justify-self-start" onClick={() => retryDead.mutate()} disabled={retryDead.isPending}>
                      <RotateCcw />
                      {t('sync.retryDead')}
                    </Button>
                  )}
                </CardContent>
              </Card>
            </div>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">{t('sync.switches')}</CardTitle>
                <CardDescription>{t('sync.switchesHint')}</CardDescription>
              </CardHeader>
              <CardContent>
                <fieldset disabled={!can('settings.manage') || save.isPending} className="grid gap-2 sm:grid-cols-2">
                  {(['enabled', 'pushStock', 'pushPrices', 'pullOrders', 'pushOrderStatus', 'vouchers'] as const).map((k) => (
                    <label key={k} className={`flex items-center gap-2 text-sm ${k === 'enabled' ? 'font-semibold sm:col-span-2' : ''}`}>
                      <Checkbox checked={s.switches[k]} disabled={k === 'vouchers' && !s.switches.pullOrders} onChange={(e) => save.mutate({ ...s.switches, [k]: e.target.checked, ...(k === 'pullOrders' && !e.target.checked ? { vouchers: false } : {}) })} />
                      <span>
                        {t(`sync.${k}`)}
                        {k === 'vouchers' && <span className="block text-xs font-normal text-stone-500">{t('sync.vouchersHint')}</span>}
                      </span>
                    </label>
                  ))}
                </fieldset>
                {!can('settings.manage') && <p className="mt-2 text-sm text-stone-500">{t('settings.readOnly')}</p>}
              </CardContent>
            </Card>
          </>
        )}
      </ListState>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('sync.conflictOrders')}</CardTitle>
          <CardDescription>{t('sync.conflictOrdersHint')}</CardDescription>
        </CardHeader>
        <CardContent>
          <ListState query={conflicts} empty={!conflicts.data?.orders.length} emptyHint={t('sync.noConflicts')}>
            <Table>
              <thead>
                <Tr>
                  <Th>{t('sync.order')}</Th>
                  <Th>{t('sync.website')}</Th>
                  <Th>{t('sync.customer')}</Th>
                  <Th className="text-end">{t('sync.total')}</Th>
                  <Th>{t('sync.reason')}</Th>
                </Tr>
              </thead>
              <tbody>
                {conflicts.data?.orders.map((o) => (
                  <Tr key={o.id}>
                    <Td>
                      <Link to={`/orders/${o.id}`} className="font-medium text-olive underline-offset-2 hover:underline dark:text-champagne" dir="ltr">
                        {o.number}
                      </Link>
                    </Td>
                    <Td dir="ltr" className="whitespace-nowrap text-start tabular-nums">{o.externalOrderId}</Td>
                    <Td>{o.customerName}</Td>
                    <Td className="text-end tabular-nums">
                      {formatMoney(o.grandTotal, locale)}
                      {Number(o.prepaid) > 0 && <Badge tone="warning" className="ms-2">{t('sync.paid')}</Badge>}
                    </Td>
                    <Td className="text-sm text-stone-600">{o.reason}</Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          </ListState>
        </CardContent>
      </Card>

      {!!conflicts.data?.events.length && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('sync.inbound')}</CardTitle>
            <CardDescription>{t('sync.inboundHint')}</CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <thead>
                <Tr>
                  <Th>{t('sync.website')}</Th>
                  <Th>{t('sync.customer')}</Th>
                  <Th>{t('sync.items')}</Th>
                  <Th>{t('sync.error')}</Th>
                  <Th />
                </Tr>
              </thead>
              <tbody>
                {conflicts.data.events.map((e) => (
                  <Tr key={e.id}>
                    <Td dir="ltr" className="whitespace-nowrap text-start tabular-nums">{e.externalId}</Td>
                    <Td>
                      {e.customerName}
                      <div className="text-xs text-stone-500">{formatMoney(e.total, locale)}</div>
                    </Td>
                    <Td className="text-sm">{e.items.join('، ')}</Td>
                    <Td className="text-sm text-red-700 dark:text-red-400">{e.error}</Td>
                    <Td className="whitespace-nowrap text-end">
                      <Button size="sm" variant="outline" onClick={() => reprocess.mutate(e.id)} disabled={reprocess.isPending}>
                        {t('sync.reprocess')}
                      </Button>{' '}
                      <Button size="sm" variant="ghost" onClick={() => ignore.mutate(e.id)} disabled={ignore.isPending}>
                        {t('sync.ignore')}
                      </Button>
                    </Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">{t('sync.events')}</CardTitle>
          <CardDescription>{t('sync.eventsHint')}</CardDescription>
        </CardHeader>
        <CardContent>
          <ListState query={events} empty={!events.data?.length} emptyHint={t('sync.queueEmpty')}>
            <Table>
              <thead>
                <Tr>
                  <Th>{t('sync.received')}</Th>
                  <Th>{t('sync.queue')}</Th>
                  <Th>{t('sync.attempts')}</Th>
                  <Th>{t('sync.nextAttempt')}</Th>
                  <Th>{t('sync.error')}</Th>
                  <Th />
                </Tr>
              </thead>
              <tbody>
                {events.data?.map((e) => (
                  <Tr key={e.id}>
                    <Td className="whitespace-nowrap text-sm">{formatDateTime(e.createdAt, locale)}</Td>
                    <Td>
                      <span className="me-2">{t(`sync.topic.${e.topic}`, { defaultValue: e.topic })}</span>
                      <Badge tone={e.status === 'DEAD' ? 'danger' : e.status === 'FAILED' ? 'warning' : 'muted'}>{t(`sync.status.${e.status}`)}</Badge>
                    </Td>
                    <Td className="tabular-nums">{e.attempts}</Td>
                    <Td className="whitespace-nowrap text-sm">{e.status === 'DEAD' ? '—' : formatDateTime(e.nextAttemptAt, locale)}</Td>
                    <Td className="max-w-xs truncate text-sm text-stone-600" title={e.lastError ?? undefined}>{e.lastError ?? '—'}</Td>
                    <Td className="text-end">
                      {(e.status === 'DEAD' || e.status === 'FAILED') && (
                        <Button size="sm" variant="outline" onClick={() => retry.mutate(e.id)} disabled={retry.isPending}>
                          {t('sync.retry')}
                        </Button>
                      )}
                    </Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          </ListState>
        </CardContent>
      </Card>
    </div>
  );
}
