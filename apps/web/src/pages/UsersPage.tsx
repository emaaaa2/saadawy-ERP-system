import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, LockOpen, MonitorSmartphone, Pencil, Plus, Power, Search } from 'lucide-react';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api, type PermissionRow, type RoleRow, type SessionRow, type UserRow } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { ConfirmDialog, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, Checkbox, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { formatDateTime, type Locale } from '@/i18n';

type Branch = { id: string; code: string; nameAr: string };

export function useRoles() {
  return useQuery({ queryKey: ['roles'], queryFn: ({ signal }) => api.get<RoleRow[]>('/roles', signal) });
}
export function usePermissionCatalog() {
  return useQuery({ queryKey: ['permissions'], queryFn: ({ signal }) => api.get<PermissionRow[]>('/permissions', signal), staleTime: Infinity });
}

export function UsersPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const { me } = useAuth();
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<UserRow | 'new' | null>(null);
  const [resetting, setResetting] = useState<UserRow | null>(null);
  const [toggling, setToggling] = useState<UserRow | null>(null);
  const [sessionsOf, setSessionsOf] = useState<UserRow | null>(null);

  const users = useQuery({ queryKey: ['users', q], queryFn: ({ signal }) => api.get<UserRow[]>(`/users${q ? `?q=${encodeURIComponent(q)}` : ''}`, signal) });
  const invalidate = () => qc.invalidateQueries({ queryKey: ['users'] });

  const unlock = useMutation({
    mutationFn: (id: string) => api.post(`/users/${id}/unlock`),
    onSuccess: () => {
      toast.success(t('users.unlocked'));
      void invalidate();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });

  const toggleStatus = useMutation({
    mutationFn: (u: UserRow) => api.patch(`/users/${u.id}`, { status: u.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE' }),
    onSuccess: () => {
      toast.success(t('common.saved'));
      setToggling(null);
      void invalidate();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader
        title={t('users.title')}
        subtitle={t('users.subtitle')}
        actions={
          <Button onClick={() => setEditing('new')}>
            <Plus />
            {t('users.new')}
          </Button>
        }
      />
      <Card>
        <div className="flex items-center gap-2 border-b border-stone-200 p-3">
          <Search className="size-4 text-stone-400" />
          <Input className="max-w-xs border-0 shadow-none focus-visible:ring-0" placeholder={t('common.search')} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th>{t('users.displayName')}</Th>
              <Th>{t('auth.username')}</Th>
              <Th>{t('users.roles')}</Th>
              <Th>{t('users.branches')}</Th>
              <Th>{t('users.status')}</Th>
              <Th>{t('users.lastLogin')}</Th>
              <Th className="text-end">{t('common.actions')}</Th>
            </Tr>
          </thead>
          <tbody>
            {users.data?.map((u) => (
              <Tr key={u.id}>
                <Td>
                  <div className="font-medium">{u.displayName}</div>
                  {u.employee && <div className="text-xs text-stone-500">{t('users.employee')}: {u.employee.name}</div>}
                </Td>
                <Td dir="ltr" className="text-start text-stone-500">{u.username}</Td>
                <Td>
                  <div className="flex flex-wrap gap-1">
                    {u.roles.map((r) => <Badge key={r.id}>{locale === 'ar' ? r.nameAr : r.nameEn}</Badge>)}
                  </div>
                </Td>
                <Td className="text-stone-500">{u.branches.map((b) => b.nameAr).join('، ') || '—'}</Td>
                <Td>
                  <div className="flex flex-wrap gap-1">
                    <Badge tone={u.status === 'ACTIVE' ? 'success' : 'muted'}>{u.status === 'ACTIVE' ? t('users.active') : t('users.inactive')}</Badge>
                    {u.lockedUntil && <Badge tone="danger">{t('users.locked')}</Badge>}
                    {u.mustChangePassword && <Badge tone="warning">{t('users.mustChange')}</Badge>}
                  </div>
                </Td>
                <Td className="whitespace-nowrap text-stone-500 tabular">{u.lastLoginAt ? formatDateTime(u.lastLoginAt, locale) : t('users.never')}</Td>
                <Td>
                  <div className="flex justify-end gap-1">
                    <Button variant="ghost" size="icon" title={t('common.edit')} onClick={() => setEditing(u)}>
                      <Pencil />
                    </Button>
                    <Button variant="ghost" size="icon" title={t('users.resetPassword')} onClick={() => setResetting(u)}>
                      <KeyRound />
                    </Button>
                    <Button variant="ghost" size="icon" title={t('users.sessions')} onClick={() => setSessionsOf(u)}>
                      <MonitorSmartphone />
                    </Button>
                    {u.lockedUntil && (
                      <Button variant="ghost" size="icon" title={t('users.unlock')} onClick={() => unlock.mutate(u.id)}>
                        <LockOpen />
                      </Button>
                    )}
                    {u.id !== me?.user.id && (
                      <Button variant="ghost" size="icon" title={u.status === 'ACTIVE' ? t('users.disable') : t('users.enable')} onClick={() => setToggling(u)}>
                        <Power className={u.status === 'ACTIVE' ? 'text-red-700' : 'text-sage'} />
                      </Button>
                    )}
                  </div>
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
        {users.isPending && <p className="p-6 text-center text-sm text-stone-500">{t('common.loading')}</p>}
      </Card>

      {editing && <UserDialog user={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={invalidate} />}
      {resetting && <ResetPasswordDialog user={resetting} onClose={() => setResetting(null)} onSaved={invalidate} />}
      {sessionsOf && <UserSessionsDialog user={sessionsOf} onClose={() => setSessionsOf(null)} />}
      {toggling && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setToggling(null)}
          title={toggling.status === 'ACTIVE' ? t('users.disable') : t('users.enable')}
          description={toggling.status === 'ACTIVE' ? t('users.disableConfirm', { name: toggling.displayName }) : toggling.displayName}
          confirmLabel={t('common.yes')}
          cancelLabel={t('common.cancel')}
          destructive={toggling.status === 'ACTIVE'}
          pending={toggleStatus.isPending}
          onConfirm={() => toggleStatus.mutate(toggling)}
        />
      )}
    </div>
  );
}

function UserDialog({ user, onClose, onSaved }: { user: UserRow | null; onClose: () => void; onSaved: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const { me } = useAuth();
  const roles = useRoles();
  const branches = useQuery({ queryKey: ['branches'], queryFn: ({ signal }) => api.get<Branch[]>('/branches', signal) });
  const catalog = usePermissionCatalog();
  const self = user?.id === me?.user.id;
  const employees = useQuery({
    queryKey: ['users', 'employee-options'],
    queryFn: ({ signal }) => api.get<{ id: string; code: number; name: string; jobTitle: string | null; branch: string; linkedUser: { id: string; username: string } | null }[]>('/users/employee-options', signal),
  });

  const [form, setForm] = useState({
    username: user?.username ?? '',
    displayName: user?.displayName ?? '',
    password: '',
    locale: (user?.locale ?? 'ar') as 'ar' | 'en',
    roleIds: user?.roles.map((r) => r.id) ?? [],
    branchIds: user?.branches.map((b) => b.id) ?? (me?.branches.length === 1 ? [me.branches[0]!.id] : []),
    employeeId: user?.employee?.id ?? '',
    overrides: Object.fromEntries((user?.permissionOverrides ?? []).map((o) => [o.key, o.granted])) as Record<string, boolean>,
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const toggle = (k: 'roleIds' | 'branchIds', id: string) =>
    setForm((f) => ({ ...f, [k]: f[k].includes(id) ? f[k].filter((x) => x !== id) : [...f[k], id] }));

  const save = useMutation({
    mutationFn: () =>
      user
        ? api.patch(`/users/${user.id}`, {
            displayName: form.displayName,
            locale: form.locale,
            branchIds: form.branchIds,
            employeeId: form.employeeId || null,
            ...(self
              ? {}
              : {
                  roleIds: form.roleIds,
                  permissionOverrides: Object.entries(form.overrides).map(([key, granted]) => ({ key, granted })),
                }),
          })
        : api.post('/users', {
            username: form.username,
            displayName: form.displayName,
            password: form.password,
            locale: form.locale,
            roleIds: form.roleIds,
            branchIds: form.branchIds,
            employeeId: form.employeeId || null,
          }),
    onSuccess: () => {
      toast.success(t('common.saved'));
      onSaved();
      onClose();
    },
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });

  const grouped = useMemo(() => {
    const m = new Map<string, PermissionRow[]>();
    for (const p of catalog.data ?? []) m.set(p.module, [...(m.get(p.module) ?? []), p]);
    return [...m.entries()];
  }, [catalog.data]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setErrors({});
    save.mutate();
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{user ? t('users.editTitle') : t('users.new')}</DialogTitle>
        </DialogHeader>
        <form onSubmit={submit} className="grid gap-5">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('users.displayName')} error={errors.displayName}>
              <Input value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} required />
            </Field>
            <Field label={t('auth.username')} error={errors.username}>
              <Input dir="ltr" value={form.username} disabled={!!user} onChange={(e) => setForm({ ...form, username: e.target.value })} required />
            </Field>
            {!user && (
              <Field label={t('users.initialPassword')} error={errors.password} hint={t('users.initialHint')}>
                <Input type="password" dir="ltr" autoComplete="new-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required />
              </Field>
            )}
            <Field label={t('users.employee')} error={errors.employeeId} hint={t('users.employeeHint')}>
              <Select value={form.employeeId} onChange={(e) => setForm({ ...form, employeeId: e.target.value })}>
                <option value="">{t('users.employeeNone')}</option>
                {employees.data?.map((e) => {
                  const taken = !!e.linkedUser && e.linkedUser.id !== user?.id;
                  return (
                    <option key={e.id} value={e.id} disabled={taken}>
                      {e.code} — {e.name}
                      {e.jobTitle ? ` (${e.jobTitle})` : ''} · {e.branch}
                      {taken ? ` — ${t('users.employeeLinkedTo', { user: e.linkedUser!.username })}` : ''}
                    </option>
                  );
                })}
              </Select>
            </Field>
            <Field label={t('common.language')}>
              <Select value={form.locale} onChange={(e) => setForm({ ...form, locale: e.target.value as 'ar' | 'en' })}>
                <option value="ar">العربية</option>
                <option value="en">English</option>
              </Select>
            </Field>
          </div>

          <Field label={t('users.roles')} error={errors.roleIds}>
            <div className="grid gap-2 rounded-lg border border-stone-200 p-3 sm:grid-cols-3">
              {roles.data?.map((r) => (
                <label key={r.id} className="flex items-center gap-2 text-sm">
                  <Checkbox checked={form.roleIds.includes(r.id)} disabled={self} onChange={() => toggle('roleIds', r.id)} />
                  {locale === 'ar' ? r.nameAr : r.nameEn}
                </label>
              ))}
            </div>
          </Field>

          <Field label={t('users.branches')} error={errors.branchIds}>
            <div className="flex flex-wrap gap-4 rounded-lg border border-stone-200 p-3">
              {branches.data?.map((b) => (
                <label key={b.id} className="flex items-center gap-2 text-sm">
                  <Checkbox checked={form.branchIds.includes(b.id)} onChange={() => toggle('branchIds', b.id)} />
                  {b.code} · {b.nameAr}
                </label>
              ))}
            </div>
          </Field>

          {user && !self && (
            <details className="rounded-lg border border-stone-200 p-3">
              <summary className="cursor-pointer text-sm font-medium">
                {t('users.overrides')} <span className="text-xs font-normal text-stone-500">— {t('users.overridesHint')}</span>
              </summary>
              <div className="mt-3 grid gap-4">
                {grouped.map(([module, perms]) => (
                  <div key={module}>
                    <p className="mb-1 text-xs font-semibold text-gold">{t(`modules.${module}`)}</p>
                    {perms.map((p) => {
                      const v = form.overrides[p.key];
                      const value = v === undefined ? 'inherit' : v ? 'grant' : 'deny';
                      return (
                        <div key={p.key} className="flex items-center justify-between gap-3 py-1 text-sm">
                          <span>{locale === 'ar' ? p.nameAr : p.nameEn}</span>
                          <Select
                            className="h-8 w-28"
                            value={value}
                            onChange={(e) =>
                              setForm((f) => {
                                const o = { ...f.overrides };
                                if (e.target.value === 'inherit') delete o[p.key];
                                else o[p.key] = e.target.value === 'grant';
                                return { ...f, overrides: o };
                              })
                            }
                          >
                            <option value="inherit">{t('users.inherit')}</option>
                            <option value="grant">{t('users.grant')}</option>
                            <option value="deny">{t('users.deny')}</option>
                          </Select>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            </details>
          )}

          <DialogFooter>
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

function ResetPasswordDialog({ user, onClose, onSaved }: { user: UserRow; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation();
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string>();
  const reset = useMutation({
    mutationFn: () => api.post(`/users/${user.id}/reset-password`, { newPassword: password }),
    onSuccess: () => {
      toast.success(t('users.resetDone'));
      onSaved();
      onClose();
    },
    onError: (e) => setError(errorToast(e, t('common.error')).newPassword),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {t('users.resetPassword')} — {user.displayName}
          </DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            reset.mutate();
          }}
        >
          <Field label={t('users.initialPassword')} error={error} hint={t('users.initialHint')}>
            <Input type="password" dir="ltr" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={reset.isPending}>
              {t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function UserSessionsDialog({ user, onClose }: { user: UserRow; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const sessions = useQuery({ queryKey: ['user-sessions', user.id], queryFn: ({ signal }) => api.get<SessionRow[]>(`/users/${user.id}/sessions`, signal) });
  const revoke = useMutation({
    mutationFn: (id: string) => api.delete(`/sessions/${id}`),
    onSuccess: () => {
      toast.success(t('sessions.revoked'));
      void qc.invalidateQueries({ queryKey: ['user-sessions', user.id] });
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            {t('users.sessions')} — {user.displayName}
          </DialogTitle>
        </DialogHeader>
        <SessionsTable rows={sessions.data ?? []} loading={sessions.isPending} onRevoke={(id) => revoke.mutate(id)} />
      </DialogContent>
    </Dialog>
  );
}

export function SessionsTable({ rows, loading, onRevoke }: { rows: SessionRow[]; loading: boolean; onRevoke: (id: string) => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  return (
    <Table>
      <thead>
        <Tr className="hover:bg-transparent">
          <Th>{t('sessions.device')}</Th>
          <Th>{t('sessions.ip')}</Th>
          <Th>{t('sessions.started')}</Th>
          <Th>{t('sessions.lastSeen')}</Th>
          <Th />
        </Tr>
      </thead>
      <tbody>
        {rows.map((s) => (
          <Tr key={s.id}>
            <Td className="max-w-64 truncate text-xs text-stone-500" title={s.userAgent ?? ''}>
              {describeAgent(s.userAgent)} {s.current && <Badge tone="success">{t('sessions.current')}</Badge>}
            </Td>
            <Td dir="ltr" className="text-start tabular">{s.ip ?? '—'}</Td>
            <Td className="whitespace-nowrap tabular">{formatDateTime(s.createdAt, locale)}</Td>
            <Td className="whitespace-nowrap tabular">{formatDateTime(s.lastSeenAt, locale)}</Td>
            <Td className="text-end">
              {!s.current && (
                <Button variant="outline" size="sm" onClick={() => onRevoke(s.id)}>
                  {t('sessions.revoke')}
                </Button>
              )}
            </Td>
          </Tr>
        ))}
        {!loading && rows.length === 0 && (
          <tr>
            <td colSpan={5} className="p-6 text-center text-sm text-stone-500">
              {t('common.none')}
            </td>
          </tr>
        )}
      </tbody>
    </Table>
  );
}

function describeAgent(ua: string | null) {
  if (!ua) return '—';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  return `${browser}${os ? ` · ${os}` : ''}`;
}
