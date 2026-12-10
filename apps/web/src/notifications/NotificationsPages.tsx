import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertOctagon, AlertTriangle, Bell, CheckCheck, Info, Settings2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, Checkbox, Field, Input, Select } from '@/components/ui/primitives';
import { ListState } from '@/components/ui/states';
import { formatDateTime, type Locale } from '@/i18n';
import { cn } from '@/lib/utils';
import { PERMISSIONS, type PermissionKey } from '@saadawy/shared';

export type Severity = 'INFO' | 'WARNING' | 'CRITICAL';
export interface NotificationItem {
  id: string;
  type: string;
  severity: Severity;
  titleAr: string;
  titleEn: string;
  link: string | null;
  occurrences: number;
  createdAt: string;
  lastOccurredAt: string;
  resolvedAt: string | null;
  readAt: string | null;
}
interface Inbox {
  items: NotificationItem[];
  unread: number;
}
interface RuleRow {
  type: string;
  kind: 'state' | 'event';
  severity: Severity;
  ar: string;
  en: string;
  descAr: string;
  descEn: string;
  permissions: string[];
  defaultRoles: string[];
  configLabels: Record<string, { ar: string; en: string; min: number; max: number }>;
  enabled: boolean;
  roleKeys: string[];
  userIds: string[];
  config: Record<string, number>;
}

/** Severity is never colour alone: icon + label. */
export function SeverityIcon({ severity, className }: { severity: Severity; className?: string }) {
  const { t } = useTranslation();
  const Icon = severity === 'CRITICAL' ? AlertOctagon : severity === 'WARNING' ? AlertTriangle : Info;
  return (
    <Icon
      aria-label={t(`notif.severity.${severity}`)}
      className={cn('size-4 shrink-0', severity === 'CRITICAL' ? 'text-red-700 dark:text-red-400' : severity === 'WARNING' ? 'text-amber-700 dark:text-champagne' : 'text-olive dark:text-sage', className)}
    />
  );
}

function relative(iso: string, locale: Locale) {
  const diff = (new Date(iso).getTime() - Date.now()) / 1000;
  const rtf = new Intl.RelativeTimeFormat(locale === 'ar' ? 'ar-EG' : 'en', { numeric: 'auto' });
  const steps: [number, Intl.RelativeTimeFormatUnit][] = [
    [60, 'second'],
    [3600, 'minute'],
    [86400, 'hour'],
    [604800, 'day'],
  ];
  const abs = Math.abs(diff);
  if (abs < 45) return rtf.format(0, 'second');
  for (let n = 1; n < steps.length; n++) if (abs < steps[n]![0]) return rtf.format(Math.round(diff / steps[n - 1]![0]), steps[n]![1]);
  return formatDateTime(iso, locale);
}

const useUnread = () =>
  useQuery({
    queryKey: ['notifications', 'unread'],
    queryFn: ({ signal }) => api.get<{ unread: number }>('/notifications/unread-count', signal).then((r) => r.unread),
    refetchInterval: 60_000,
  });

function useMarkRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string | 'all') => (id === 'all' ? api.post('/notifications/read-all') : api.post(`/notifications/${id}/read`)),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['notifications'] }),
  });
}

function Row({ n, onOpen, compact }: { n: NotificationItem; onOpen: (n: NotificationItem) => void; compact?: boolean }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const unread = !n.readAt && !n.resolvedAt;
  return (
    <button
      type="button"
      onClick={() => onOpen(n)}
      className={cn('flex w-full items-start gap-3 rounded-md px-3 py-2.5 text-start text-sm transition-colors hover:bg-tint/40', n.resolvedAt && 'opacity-60')}
    >
      <SeverityIcon severity={n.severity} className="mt-0.5" />
      <span className="min-w-0 flex-1">
        <span className={cn('block', unread ? 'font-semibold text-ink' : 'text-stone-600', compact && 'line-clamp-2')}>{locale === 'ar' ? n.titleAr : n.titleEn}</span>
        <span className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-stone-500">
          <span title={formatDateTime(n.lastOccurredAt, locale)}>{relative(n.lastOccurredAt, locale)}</span>
          {n.occurrences > 1 && <Badge tone="muted">{t('notif.times', { n: n.occurrences })}</Badge>}
          {n.resolvedAt && <Badge tone="success">{t('notif.resolved')}</Badge>}
        </span>
      </span>
      {unread && <span className="mt-1.5 size-2 shrink-0 rounded-full bg-gold" aria-label={t('notif.unread')} />}
    </button>
  );
}

/** Header bell: unread count (open alerts only), latest open alerts, mark all, link to the centre. */
export function NotificationBell() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const unread = useUnread();
  const [open, setOpen] = useState(false);
  const list = useQuery({
    queryKey: ['notifications', 'bell'],
    queryFn: ({ signal }) => api.get<Inbox>('/notifications?status=open&limit=8', signal),
    enabled: open,
  });
  const mark = useMarkRead();
  const count = unread.data ?? 0;
  const go = (n: NotificationItem) => {
    if (!n.readAt) mark.mutate(n.id);
    setOpen(false);
    if (n.link) navigate(n.link);
  };
  return (
    <DropdownMenu.Root dir={i18n.dir()} open={open} onOpenChange={setOpen}>
      <DropdownMenu.Trigger asChild>
        <Button variant="ghost" size="icon" className="relative" aria-label={count ? `${t('notif.bell')}: ${count} ${t('notif.unread')}` : t('notif.bell')} title={t('notif.bell')}>
          <Bell />
          {count > 0 && (
            <span className="absolute -end-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-red-700 px-1 text-[10px] font-semibold leading-none text-white tabular-nums">
              {count > 99 ? '99+' : count}
            </span>
          )}
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" sideOffset={6} className="z-50 w-[min(26rem,calc(100vw-1rem))] rounded-lg border border-stone-200 bg-surface text-ink shadow-lg">
          <div className="flex items-center justify-between gap-2 border-b border-stone-200 px-3 py-2">
            <span className="text-sm font-semibold">{t('notif.title')}</span>
            {count > 0 && (
              <Button variant="ghost" size="sm" onClick={() => mark.mutate('all')} disabled={mark.isPending}>
                <CheckCheck />
                {t('notif.markAll')}
              </Button>
            )}
          </div>
          <div className="max-h-[60vh] overflow-y-auto p-1">
            <ListState query={list} empty={!list.data?.items.length} emptyHint={t('notif.noneHint')}>
              {list.data?.items.map((n) => (
                <DropdownMenu.Item key={n.id} asChild onSelect={(e) => e.preventDefault()}>
                  <div className="outline-none data-[highlighted]:bg-tint/30 rounded-md">
                    <Row n={n} onOpen={go} compact />
                  </div>
                </DropdownMenu.Item>
              ))}
            </ListState>
          </div>
          <div className="border-t border-stone-200 p-1">
            <DropdownMenu.Item asChild>
              <Link to="/notifications" className="block rounded-md px-3 py-2 text-center text-sm font-medium text-olive outline-none hover:bg-tint/40 data-[highlighted]:bg-tint/40 dark:text-champagne">
                {t('notif.viewAll')}
              </Link>
            </DropdownMenu.Item>
          </div>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export function NotificationsPage() {
  const { t, i18n } = useTranslation();
  const { can } = useAuth();
  const navigate = useNavigate();
  const [status, setStatus] = useState<'open' | 'unread' | 'all'>('open');
  const [type, setType] = useState('');
  const types = useQuery({ queryKey: ['notification-rules'], queryFn: ({ signal }) => api.get<RuleRow[]>('/notification-rules', signal), enabled: can('settings.manage') });
  const list = useInfiniteQuery({
    queryKey: ['notifications', 'page', status, type],
    queryFn: ({ signal, pageParam }) => {
      const q = new URLSearchParams({ status, limit: '30', ...(type ? { type } : {}), ...(pageParam ? { before: pageParam } : {}) });
      return api.get<Inbox>(`/notifications?${q}`, signal);
    },
    initialPageParam: '',
    getNextPageParam: (last) => (last.items.length < 30 ? undefined : last.items[last.items.length - 1]!.lastOccurredAt),
  });
  const mark = useMarkRead();
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  const unread = list.data?.pages[0]?.unread ?? 0;
  const go = (n: NotificationItem) => {
    if (!n.readAt) mark.mutate(n.id);
    if (n.link) navigate(n.link);
  };
  return (
    <div className="mx-auto grid max-w-4xl grid-cols-[minmax(0,1fr)] gap-4">
      <PageHeader
        title={t('notif.title')}
        subtitle={t('notif.subtitle')}
        actions={
          <div className="flex flex-wrap gap-2">
            {can('settings.manage') && (
              <Button variant="outline" asChild>
                <Link to="/notifications/rules">
                  <Settings2 />
                  {t('notif.rules')}
                </Link>
              </Button>
            )}
            <Button variant="outline" onClick={() => mark.mutate('all')} disabled={!unread || mark.isPending}>
              <CheckCheck />
              {t('notif.markAll')}
            </Button>
          </div>
        }
      />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex border-b border-stone-200" role="tablist">
          {(['open', 'unread', 'all'] as const).map((k) => (
            <button key={k} role="tab" aria-selected={status === k} onClick={() => setStatus(k)} className={cn('-mb-px shrink-0 whitespace-nowrap border-b-2 px-4 py-2 text-sm', status === k ? 'border-gold font-semibold' : 'border-transparent text-stone-500 hover:text-ink')}>
              {t(`notif.${k}`)}
              {k === 'unread' && unread > 0 && <span className="ms-1.5 tabular-nums">({unread})</span>}
            </button>
          ))}
        </div>
        {types.data && (
          <Select className="w-auto min-w-48" value={type} onChange={(e) => setType(e.target.value)} aria-label={t('notif.allTypes')}>
            <option value="">{t('notif.allTypes')}</option>
            {types.data.map((r) => (
              <option key={r.type} value={r.type}>
                {i18n.language === 'ar' ? r.ar : r.en}
              </option>
            ))}
          </Select>
        )}
      </div>
      <Card>
        <CardContent className="p-2">
          <ListState query={list} empty={!items.length} emptyHint={t('notif.noneHint')}>
            <div className="divide-y divide-stone-200">
              {items.map((n) => (
                <div key={n.id} className="flex items-center gap-2">
                  <Row n={n} onOpen={go} />
                  {!n.readAt && !n.resolvedAt && (
                    <Button variant="ghost" size="icon" title={t('notif.markRead')} aria-label={t('notif.markRead')} onClick={() => mark.mutate(n.id)}>
                      <CheckCheck />
                    </Button>
                  )}
                </div>
              ))}
            </div>
            {list.hasNextPage && (
              <div className="p-2 text-center">
                <Button variant="outline" size="sm" onClick={() => void list.fetchNextPage()} disabled={list.isFetchingNextPage}>
                  {t('notif.loadMore')}
                </Button>
              </div>
            )}
          </ListState>
        </CardContent>
      </Card>
    </div>
  );
}

interface Role {
  id: string;
  key: string;
  nameAr: string;
  nameEn: string;
}
interface UserRow {
  id: string;
  username: string;
  displayName: string;
  status: string;
}

export function NotificationRulesPage() {
  const { t, i18n } = useTranslation();
  const ar = i18n.language === 'ar';
  const { can } = useAuth();
  const rules = useQuery({ queryKey: ['notification-rules'], queryFn: ({ signal }) => api.get<RuleRow[]>('/notification-rules', signal) });
  const roles = useQuery({ queryKey: ['roles'], queryFn: ({ signal }) => api.get<Role[]>('/roles', signal), enabled: can('users.manage') });
  const [editing, setEditing] = useState<RuleRow | null>(null);
  const roleName = (key: string) => {
    const r = roles.data?.find((x) => x.key === key);
    return r ? (ar ? r.nameAr : r.nameEn) : key;
  };
  return (
    <div className="mx-auto grid max-w-5xl grid-cols-[minmax(0,1fr)] gap-4">
      <PageHeader title={t('rules.title')} subtitle={t('rules.subtitle')} />
      <ListState query={rules} empty={!rules.data?.length}>
        <div className="grid gap-3 md:grid-cols-2">
          {rules.data?.map((r) => (
            <Card key={r.type} className={cn(!r.enabled && 'opacity-70')}>
              <CardContent className="grid gap-2 p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 items-start gap-2">
                    <SeverityIcon severity={r.severity} className="mt-0.5" />
                    <div className="min-w-0">
                      <div className="font-semibold">{ar ? r.ar : r.en}</div>
                      <p className="mt-0.5 text-xs text-stone-500">{ar ? r.descAr : r.descEn}</p>
                    </div>
                  </div>
                  <Badge tone={r.enabled ? 'success' : 'muted'}>{r.enabled ? t('rules.enabled') : t('rules.disabled')}</Badge>
                </div>
                <div className="flex flex-wrap gap-1">
                  {r.roleKeys.length || r.userIds.length ? (
                    <>
                      {r.roleKeys.map((k) => (
                        <Badge key={k}>{roleName(k)}</Badge>
                      ))}
                      {r.userIds.length > 0 && <Badge tone="warning">{`${t('rules.users')}: ${r.userIds.length}`}</Badge>}
                    </>
                  ) : (
                    <Badge tone="danger">{t('rules.noRecipients')}</Badge>
                  )}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-stone-500">
                  <span>
                    {r.kind === 'state' ? t('rules.state') : t('rules.event')}
                    {Object.entries(r.configLabels).map(([k, l]) => ` · ${ar ? l.ar : l.en}: ${r.config[k]}`)}
                  </span>
                  <Button size="sm" variant="outline" onClick={() => setEditing(r)}>
                    {t('rules.edit')}
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      </ListState>
      {editing && <RuleDialog rule={editing} roles={roles.data ?? []} onClose={() => setEditing(null)} />}
    </div>
  );
}

function RuleDialog({ rule, roles, onClose }: { rule: RuleRow; roles: Role[]; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const ar = i18n.language === 'ar';
  const { can } = useAuth();
  const qc = useQueryClient();
  const [v, setV] = useState({ enabled: rule.enabled, roleKeys: rule.roleKeys, userIds: rule.userIds, config: rule.config });
  const users = useQuery({ queryKey: ['users'], queryFn: ({ signal }) => api.get<UserRow[]>('/users', signal), enabled: can('users.manage') });
  const save = useMutation({
    mutationFn: () => api.put(`/notification-rules/${rule.type}`, v),
    onSuccess: () => {
      toast.success(t('rules.saved', { name: ar ? rule.ar : rule.en }));
      void qc.invalidateQueries({ queryKey: ['notification-rules'] });
      void qc.invalidateQueries({ queryKey: ['notifications'] });
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  const toggle = (list: string[], id: string, on: boolean) => (on ? [...new Set([...list, id])] : list.filter((x) => x !== id));
  const roleOptions = roles.length ? roles : rule.roleKeys.map((k) => ({ id: k, key: k, nameAr: k, nameEn: k }));
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{ar ? rule.ar : rule.en}</DialogTitle>
          <DialogDescription>{ar ? rule.descAr : rule.descEn}</DialogDescription>
        </DialogHeader>
        <label className="flex items-center justify-between gap-3 rounded-lg border border-stone-200 p-3 font-medium">
          {v.enabled ? t('rules.enabled') : t('rules.disabled')}
          <Checkbox checked={v.enabled} onChange={(e) => setV({ ...v, enabled: e.target.checked })} />
        </label>
        {Object.entries(rule.configLabels).length > 0 && (
          <div className="grid gap-3 sm:grid-cols-2">
            {Object.entries(rule.configLabels).map(([k, l]) => (
              <Field key={k} label={ar ? l.ar : l.en}>
                <Input dir="ltr" inputMode="numeric" type="number" min={l.min} max={l.max} value={v.config[k] ?? ''} onChange={(e) => setV({ ...v, config: { ...v.config, [k]: e.target.value === '' ? 0 : Number(e.target.value) } })} />
              </Field>
            ))}
          </div>
        )}
        <fieldset className="grid gap-2">
          <legend className="mb-1 text-sm font-medium">{t('rules.roles')}</legend>
          <div className="grid gap-1.5 sm:grid-cols-2">
            {roleOptions.map((r) => (
              <label key={r.key} className="flex items-center gap-2 text-sm">
                <Checkbox checked={v.roleKeys.includes(r.key)} onChange={(e) => setV({ ...v, roleKeys: toggle(v.roleKeys, r.key, e.target.checked) })} />
                {ar ? r.nameAr : r.nameEn}
              </label>
            ))}
          </div>
        </fieldset>
        {users.data && (
          <fieldset className="grid gap-2">
            <legend className="mb-1 text-sm font-medium">{t('rules.users')}</legend>
            <div className="grid max-h-40 gap-1.5 overflow-y-auto sm:grid-cols-2">
              {users.data
                .filter((u) => u.status === 'ACTIVE')
                .map((u) => (
                  <label key={u.id} className="flex items-center gap-2 text-sm">
                    <Checkbox checked={v.userIds.includes(u.id)} onChange={(e) => setV({ ...v, userIds: toggle(v.userIds, u.id, e.target.checked) })} />
                    {u.displayName} <span className="text-xs text-stone-500" dir="ltr">({u.username})</span>
                  </label>
                ))}
            </div>
          </fieldset>
        )}
        <p className="text-xs text-stone-500">{t('rules.needs', { p: rule.permissions.map((p) => (ar ? PERMISSIONS[p as PermissionKey]?.ar : PERMISSIONS[p as PermissionKey]?.en) ?? p).join(' / ') })}</p>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button onClick={() => save.mutate()} disabled={save.isPending}>
            {t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
