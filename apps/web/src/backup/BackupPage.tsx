import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertOctagon, CheckCircle2, Download, FlaskConical, HardDrive, History, KeyRound, Save, ShieldAlert, XCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast } from '@/auth/auth';
import { PageHeader, StatusDot } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle, Checkbox, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { ListState } from '@/components/ui/states';
import { formatDateTime, type Locale } from '@/i18n';
import { formatNumber } from '@/lib/format';

interface Policy {
  enabled: boolean;
  everyMinutes: number;
  keepHours: number;
  keepDays: number;
  keepWeeks: number;
  keepManualDays: number;
  includeFiles: boolean;
  secondary: boolean;
  cloud: boolean;
  cloudEveryHours: number;
  verifyEveryDays: number;
}
interface VerifyResult {
  ok: boolean;
  at: string;
  tables: number;
  rows: number;
  mismatches: string[];
  filesMissing: number;
  copies: { target: string; ok: boolean; error?: string }[];
  error?: string;
}
interface Archive {
  id: string;
  name: string | null;
  kind: 'AUTO' | 'MANUAL' | 'PRE_RESTORE' | 'RESTORE';
  status: 'RUNNING' | 'SUCCESS' | 'FAILED' | 'VERIFIED';
  sizeBytes: number | null;
  copies: { target: 'SECONDARY' | 'CLOUD'; ok: boolean; at: string; error?: string }[];
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  verifiedAt: string | null;
  verifyResult: VerifyResult | null;
  prunedAt: string | null;
  available: boolean;
  rows: number | null;
  files: { count: number; bytes: number } | null;
  triggeredBy?: string | null;
  restoredFrom: string | null;
}
interface Status {
  configured: boolean;
  toolsFound: boolean;
  busy: string | null;
  maintenance: boolean;
  policy: Policy;
  secondary: { configured: boolean; reachable: boolean | null };
  cloud: { configured: boolean };
  lastSuccess: Archive | null;
  lastAttempt: Archive | null;
  lastVerified: Archive | null;
  nextDueAt: string | null;
  kept: { count: number; bytes: number };
}

export function formatBytes(n: number | null | undefined, locale: Locale) {
  if (n === null || n === undefined) return '—';
  const units = locale === 'ar' ? ['بايت', 'ك.ب', 'م.ب', 'ج.ب'] : ['B', 'KB', 'MB', 'GB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${formatNumber(i === 0 ? v : v.toFixed(1), locale)} ${units[i]}`;
}

const STATUS_TONE = { RUNNING: 'warning', SUCCESS: 'default', FAILED: 'danger', VERIFIED: 'success' } as const;

export function BackupPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const [showPruned, setShowPruned] = useState(false);
  const [restoring, setRestoring] = useState<Archive | null>(null);
  const status = useQuery({ queryKey: ['backups', 'status'], queryFn: ({ signal }) => api.get<Status>('/backups/status', signal), refetchInterval: 15_000 });
  const list = useQuery({ queryKey: ['backups', 'list', showPruned], queryFn: ({ signal }) => api.get<Archive[]>(`/backups?includePruned=${showPruned}`, signal), refetchInterval: 30_000 });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['backups'] });
  const onError = (e: unknown) => errorToast(e, t('common.error'));

  const run = useMutation({
    mutationFn: () => api.post<Archive>('/backups/run'),
    onSuccess: (r) => {
      if (r.status === 'FAILED') toast.error(t('backup.runFailed', { error: r.error }));
      else toast.success(t('backup.ran', { name: r.name }));
      refresh();
    },
    onError: (e) => (onError(e), refresh()),
  });
  const verify = useMutation({
    mutationFn: (id: string) => api.post<Archive>(`/backups/${id}/verify`),
    onMutate: () => toast.info(t('backup.verifying')),
    onSuccess: (r) => {
      const v = r.verifyResult!;
      if (v.ok) toast.success(t('backup.verified', { tables: v.tables, rows: formatNumber(v.rows, locale) }));
      else toast.error(t('backup.verifyFail', { error: v.error ?? v.mismatches[0] ?? v.copies.find((c) => !c.ok)?.error ?? '' }));
      refresh();
    },
    onError: (e) => (onError(e), refresh()),
  });

  const s = status.data;
  const busy = !!s?.busy || run.isPending || verify.isPending;

  return (
    <div className="mx-auto grid max-w-6xl grid-cols-[minmax(0,1fr)] gap-4">
      <PageHeader
        title={t('backup.title')}
        subtitle={t('backup.subtitle')}
        actions={
          <Button onClick={() => run.mutate()} disabled={busy || !s?.configured || !s?.toolsFound}>
            <HardDrive className={run.isPending ? 'animate-pulse' : undefined} />
            {t('backup.runNow')}
          </Button>
        }
      />
      <ListState query={status} empty={false}>
        {s && (
          <>
            {!s.configured && (
              <Banner icon={<KeyRound className="mt-0.5 size-5 shrink-0" />} title={t('backup.notConfigured')} hint={t('backup.notConfiguredHint')} />
            )}
            {s.configured && !s.toolsFound && <Banner icon={<ShieldAlert className="mt-0.5 size-5 shrink-0" />} title={t('backup.toolsMissing')} hint={t('backup.toolsMissingHint')} />}
            {(s.busy || s.maintenance) && (
              <div role="status" className="rounded-xl border border-stone-200 bg-tint/40 p-3 text-sm">
                {s.maintenance ? t('backup.maintenance') : t('backup.busy', { job: s.busy })}
              </div>
            )}

            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Card className={s.lastAttempt?.status === 'FAILED' ? 'border-red-300 dark:border-red-900' : undefined}>
                <CardContent className="grid gap-1 p-4">
                  <span className="text-xs text-stone-500">{t('backup.lastSuccess')}</span>
                  <span className="text-lg font-semibold">{s.lastSuccess ? formatDateTime(s.lastSuccess.startedAt, locale) : t('backup.never')}</span>
                  {s.lastSuccess && <span className="text-xs text-stone-500">{formatBytes(s.lastSuccess.sizeBytes, locale)}</span>}
                  {s.lastAttempt?.status === 'FAILED' && (
                    <span className="line-clamp-2 text-xs text-red-700 dark:text-red-400" title={s.lastAttempt.error ?? ''}>
                      {t('backup.runFailed', { error: s.lastAttempt.error })}
                    </span>
                  )}
                </CardContent>
              </Card>
              <Card>
                <CardContent className="grid gap-1 p-4">
                  <span className="text-xs text-stone-500">{t('backup.next')}</span>
                  <span className="text-lg font-semibold">{s.policy.enabled && s.nextDueAt ? formatDateTime(s.nextDueAt, locale) : t('backup.autoOff')}</span>
                  <span className="text-xs text-stone-500">{t('backup.kept', { n: s.kept.count, size: formatBytes(s.kept.bytes, locale) })}</span>
                </CardContent>
              </Card>
              <Card className={s.lastVerified?.verifyResult && !s.lastVerified.verifyResult.ok ? 'border-red-300 dark:border-red-900' : undefined}>
                <CardContent className="grid gap-1 p-4">
                  <span className="text-xs text-stone-500">{t('backup.lastVerify')}</span>
                  {s.lastVerified?.verifyResult ? (
                    <>
                      <span className="flex items-center gap-2 text-lg font-semibold">
                        <StatusDot ok={s.lastVerified.verifyResult.ok} />
                        {s.lastVerified.verifyResult.ok ? t('backup.verifyOk') : t('backup.verifyFailed')}
                      </span>
                      <span className="text-xs text-stone-500">{formatDateTime(s.lastVerified.verifyResult.at, locale)}</span>
                    </>
                  ) : (
                    <span className="text-lg font-semibold">{t('backup.never')}</span>
                  )}
                </CardContent>
              </Card>
              <Card>
                <CardContent className="grid gap-1.5 p-4 text-sm">
                  <span className="text-xs text-stone-500">{t('backup.places')}</span>
                  <Place label={t('backup.local')} ok={s.configured} />
                  <Place label={t('backup.secondary')} ok={s.secondary.configured ? s.secondary.reachable === true : null} note={!s.secondary.configured ? t('backup.notSet') : s.secondary.reachable === false ? t('backup.unreachable') : undefined} />
                  <Place label={t('backup.cloud')} ok={s.cloud.configured ? true : null} note={!s.cloud.configured ? t('backup.notSet') : undefined} />
                </CardContent>
              </Card>
            </div>

            <PolicyCard policy={s.policy} onSaved={refresh} />
          </>
        )}
      </ListState>

      <Card>
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base">{t('backup.archives')}</CardTitle>
            <CardDescription>{t('backup.archivesHint')}</CardDescription>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={showPruned} onChange={(e) => setShowPruned(e.target.checked)} />
            {t('backup.showPruned')}
          </label>
        </CardHeader>
        <CardContent>
          <ListState query={list} empty={!list.data?.length} emptyHint={t('backup.noArchives')}>
            <Table>
              <thead>
                <Tr>
                  <Th>{t('backup.when')}</Th>
                  <Th>{t('backup.state')}</Th>
                  <Th className="text-end">{t('backup.size')}</Th>
                  <Th>{t('backup.content')}</Th>
                  <Th>{t('backup.copies')}</Th>
                  <Th />
                </Tr>
              </thead>
              <tbody>
                {list.data?.map((a) => (
                  <Tr key={a.id} className={a.prunedAt ? 'opacity-60' : undefined}>
                    <Td className="whitespace-nowrap">
                      <div className="font-medium">{formatDateTime(a.startedAt, locale)}</div>
                      <div className="text-xs text-stone-500">
                        {t(`backup.kind.${a.kind}`)}
                        {a.triggeredBy ? ` · ${a.triggeredBy}` : ''}
                      </div>
                    </Td>
                    <Td>
                      <div className="flex flex-wrap items-center gap-1">
                        <Badge tone={STATUS_TONE[a.status]}>{t(`backup.status.${a.status}`)}</Badge>
                        {a.prunedAt && <Badge>{t('backup.pruned')}</Badge>}
                      </div>
                      {a.error && <div className="mt-1 max-w-xs text-xs text-red-700 dark:text-red-400">{a.error}</div>}
                      {a.verifyResult && !a.verifyResult.ok && (
                        <div className="mt-1 max-w-xs text-xs text-red-700 dark:text-red-400">{a.verifyResult.error ?? a.verifyResult.mismatches[0] ?? a.verifyResult.copies.find((c) => !c.ok)?.error}</div>
                      )}
                    </Td>
                    <Td className="text-end tabular-nums whitespace-nowrap">{formatBytes(a.sizeBytes, locale)}</Td>
                    <Td className="text-sm text-stone-600 dark:text-stone-400">{a.restoredFrom ? <span dir="auto">{t('backup.restoreFrom', { name: a.restoredFrom })}</span> : a.rows !== null ? t('backup.rowsFiles', { rows: formatNumber(a.rows, locale), files: formatNumber(a.files?.count ?? 0, locale) }) : '—'}</Td>
                    <Td>
                      <div className="flex flex-col gap-0.5 text-xs">
                        {a.copies.map((c) => (
                          <span key={c.target} className="flex items-center gap-1" title={c.error}>
                            {c.ok ? <CheckCircle2 className="size-3.5 text-sage" aria-hidden /> : <XCircle className="size-3.5 text-red-600" aria-hidden />}
                            {c.target === 'CLOUD' ? t('backup.cloud') : t('backup.secondary')}
                          </span>
                        ))}
                      </div>
                    </Td>
                    <Td className="whitespace-nowrap text-end">
                      {a.available && (
                        <div className="flex justify-end gap-1">
                          <Button size="sm" variant="outline" onClick={() => verify.mutate(a.id)} disabled={busy} title={t('backup.verify')}>
                            <FlaskConical />
                            <span className="max-lg:sr-only">{t('backup.verify')}</span>
                          </Button>
                          <Button size="sm" variant="ghost" asChild title={t('backup.downloadHint')}>
                            <a href={`/api/v1/backups/${a.id}/download`} download={a.name ?? undefined}>
                              <Download />
                              <span className="sr-only">{t('backup.download')}</span>
                            </a>
                          </Button>
                          <Button size="sm" variant="ghost" className="text-red-700 hover:text-red-800 dark:text-red-400" onClick={() => setRestoring(a)} disabled={busy}>
                            <History />
                            {t('backup.restore')}
                          </Button>
                        </div>
                      )}
                    </Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          </ListState>
        </CardContent>
      </Card>

      {restoring && <RestoreDialog archive={restoring} onClose={() => setRestoring(null)} />}
    </div>
  );
}

function Banner({ icon, title, hint }: { icon: React.ReactNode; title: string; hint: string }) {
  return (
    <div role="alert" className="flex gap-3 rounded-xl border border-amber-300 bg-champagne/30 p-4 text-sm dark:border-gold/40 dark:bg-gold/10">
      {icon}
      <div>
        <div className="font-semibold">{title}</div>
        <p className="mt-1 text-stone-600 dark:text-stone-400">{hint}</p>
      </div>
    </div>
  );
}

function Place({ label, ok, note }: { label: string; ok: boolean | null; note?: string }) {
  return (
    <span className="flex items-center gap-2">
      {ok === null ? <span className="inline-block size-2.5 rounded-full bg-stone-300 dark:bg-stone-600" aria-hidden /> : <StatusDot ok={ok} />}
      <span>{label}</span>
      {note && <span className="text-xs text-stone-500">({note})</span>}
    </span>
  );
}

function PolicyCard({ policy, onSaved }: { policy: Policy; onSaved: () => void }) {
  const { t } = useTranslation();
  const [p, setP] = useState(policy);
  useEffect(() => setP(policy), [policy]);
  const dirty = JSON.stringify(p) !== JSON.stringify(policy);
  const save = useMutation({
    mutationFn: () => api.put('/backups/policy', { value: p }),
    onSuccess: () => (toast.success(t('backup.saved')), onSaved()),
    onError: (e) => errorToast(e, t('common.error')),
  });
  const num = (k: keyof Policy) => ({
    type: 'number' as const,
    inputMode: 'numeric' as const,
    value: String(p[k]),
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setP({ ...p, [k]: Number(e.target.value) }),
    className: 'w-28 tabular-nums',
  });
  const box = (k: keyof Policy, label: string, disabled = false) => (
    <label className="flex items-center gap-2 text-sm">
      <Checkbox checked={p[k] as boolean} disabled={disabled} onChange={(e) => setP({ ...p, [k]: e.target.checked })} />
      {label}
    </label>
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t('backup.policy')}</CardTitle>
        <CardDescription>{t('backup.policyHint')}</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <div className="flex flex-wrap items-center gap-3">
            {box('enabled', t('backup.enabled'))}
            <Select aria-label={t('backup.everyMinutes')} value={p.everyMinutes} disabled={!p.enabled} onChange={(e) => setP({ ...p, everyMinutes: Number(e.target.value) })} className="w-40">
              {[15, 30, 60, 120, 240, 720, 1440].map((m) => (
                <option key={m} value={m}>
                  {t('backup.everyMinutes')} {m < 60 ? t('backup.minutes', { n: m }) : m === 1440 ? t('backup.day') : t('backup.hours', { n: m / 60 })}
                </option>
              ))}
            </Select>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Field label={t('backup.keepHours')}>
              <Input {...num('keepHours')} min={1} max={720} />
            </Field>
            <Field label={t('backup.keepDays')}>
              <Input {...num('keepDays')} min={0} max={365} />
            </Field>
            <Field label={t('backup.keepWeeks')}>
              <Input {...num('keepWeeks')} min={0} max={260} />
            </Field>
            <Field label={t('backup.keepManualDays')}>
              <Input {...num('keepManualDays')} min={1} max={3650} />
            </Field>
          </div>
          <div className="grid gap-2 sm:grid-cols-3">
            {box('includeFiles', t('backup.includeFiles'))}
            {box('secondary', t('backup.secondaryCopy'))}
            {box('cloud', t('backup.cloudCopy'))}
          </div>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Field label={t('backup.cloudEveryHours')}>
              <Input {...num('cloudEveryHours')} min={1} max={168} disabled={!p.cloud} />
            </Field>
            <Field label={t('backup.verifyEveryDays')}>
              <Input {...num('verifyEveryDays')} min={0} max={90} />
            </Field>
          </div>
          <div>
            <Button type="submit" disabled={!dirty || save.isPending}>
              <Save />
              {t('backup.save')}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

function RestoreDialog({ archive, onClose }: { archive: Archive; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const [word, setWord] = useState('');
  const [password, setPassword] = useState('');
  const restore = useMutation({
    mutationFn: () => api.post<{ ok: boolean }>(`/backups/${archive.id}/restore`, { confirm: word.trim(), password }),
    onSuccess: () => {
      toast.success(t('backup.restored'));
      // Every session was closed by the restore.
      setTimeout(() => window.location.assign('/login'), 1200);
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  const wordOk = ['استعادة', 'RESTORE'].includes(word.trim());
  return (
    <Dialog open onOpenChange={(o) => !o && !restore.isPending && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <AlertOctagon className="size-5 text-red-700 dark:text-red-400" aria-hidden />
            {t('backup.restoreTitle', { name: formatDateTime(archive.startedAt, locale) })}
          </DialogTitle>
          <DialogDescription>{t('backup.restoreWarn', { at: formatDateTime(archive.startedAt, locale) })}</DialogDescription>
        </DialogHeader>
        <p className="rounded-lg bg-tint/50 p-3 text-sm">{t('backup.restoreSafety')}</p>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (wordOk && password) restore.mutate();
          }}
        >
          <Field label={t('backup.typeWord')}>
            <Input value={word} onChange={(e) => setWord(e.target.value)} placeholder={t('backup.word')} autoComplete="off" disabled={restore.isPending} />
          </Field>
          <Field label={t('backup.password')}>
            <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" disabled={restore.isPending} />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={restore.isPending}>
              {t('backup.cancel')}
            </Button>
            <Button type="submit" variant="destructive" disabled={!wordOk || !password || restore.isPending}>
              <History />
              {restore.isPending ? t('backup.restoring') : t('backup.restoreNow')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
