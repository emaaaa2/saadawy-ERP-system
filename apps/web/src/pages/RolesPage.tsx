import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api, type PermissionRow, type RoleRow } from '@/api';
import { errorToast } from '@/auth/auth';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, Checkbox, Field, Input } from '@/components/ui/primitives';
import { type Locale } from '@/i18n';
import { usePermissionCatalog, useRoles } from './UsersPage';

export function RolesPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const roles = useRoles();
  const catalog = usePermissionCatalog();
  const [editing, setEditing] = useState<RoleRow | 'new' | null>(null);
  const [deleting, setDeleting] = useState<RoleRow | null>(null);
  const names = useMemo(() => new Map((catalog.data ?? []).map((p) => [p.key, locale === 'ar' ? p.nameAr : p.nameEn])), [catalog.data, locale]);

  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/roles/${id}`),
    onSuccess: () => {
      toast.success(t('common.saved'));
      setDeleting(null);
      void qc.invalidateQueries({ queryKey: ['roles'] });
    },
    onError: (e) => errorToast(e, t('common.error')),
  });

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader
        title={t('roles.title')}
        subtitle={t('roles.subtitle')}
        actions={
          <Button onClick={() => setEditing('new')}>
            <Plus />
            {t('roles.new')}
          </Button>
        }
      />
      <div className="grid gap-4 md:grid-cols-2">
        {roles.data?.map((r) => (
          <Card key={r.id}>
            <CardContent className="grid gap-3 pt-5">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="font-semibold">{locale === 'ar' ? r.nameAr : r.nameEn}</p>
                  <p className="text-xs text-stone-500">
                    {t('roles.users')}: {r.userCount}
                    {r.maxDiscountPercent && ` · ${t('roles.maxDiscount')}: ${r.maxDiscountPercent}%`}
                  </p>
                </div>
                <div className="flex items-center gap-1">
                  {r.isSystem && <Badge tone="muted">{t('roles.system')}</Badge>}
                  {r.key !== 'SUPER_ADMIN' && (
                    <Button variant="ghost" size="icon" title={t('common.edit')} onClick={() => setEditing(r)}>
                      <Pencil />
                    </Button>
                  )}
                  {!r.isSystem && (
                    <Button variant="ghost" size="icon" title={t('common.delete')} onClick={() => setDeleting(r)}>
                      <Trash2 className="text-red-700" />
                    </Button>
                  )}
                </div>
              </div>
              {r.key === 'SUPER_ADMIN' ? (
                <p className="text-sm text-stone-500">{t('roles.superAdminNote')}</p>
              ) : (
                <div className="flex flex-wrap gap-1">
                  {r.permissions.map((p) => (
                    <Badge key={p} tone="default">
                      {names.get(p) ?? p}
                    </Badge>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        ))}
      </div>
      {editing && catalog.data && (
        <RoleDialog
          role={editing === 'new' ? null : editing}
          catalog={catalog.data}
          onClose={() => setEditing(null)}
          onSaved={() => qc.invalidateQueries({ queryKey: ['roles'] })}
        />
      )}
      {deleting && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setDeleting(null)}
          title={t('common.delete')}
          description={t('roles.deleteConfirm', { name: locale === 'ar' ? deleting.nameAr : deleting.nameEn })}
          confirmLabel={t('common.delete')}
          cancelLabel={t('common.cancel')}
          destructive
          pending={remove.isPending}
          onConfirm={() => remove.mutate(deleting.id)}
        />
      )}
    </div>
  );
}

function RoleDialog({ role, catalog, onClose, onSaved }: { role: RoleRow | null; catalog: PermissionRow[]; onClose: () => void; onSaved: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const [form, setForm] = useState({
    nameAr: role?.nameAr ?? '',
    nameEn: role?.nameEn ?? '',
    maxDiscountPercent: role?.maxDiscountPercent ?? '',
    permissions: new Set(role?.permissions ?? []),
  });
  const [errors, setErrors] = useState<Record<string, string>>({});

  const grouped = useMemo(() => {
    const m = new Map<string, PermissionRow[]>();
    for (const p of catalog) m.set(p.module, [...(m.get(p.module) ?? []), p]);
    return [...m.entries()];
  }, [catalog]);

  const toggle = (keys: string[], on: boolean) =>
    setForm((f) => {
      const s = new Set(f.permissions);
      keys.forEach((k) => (on ? s.add(k) : s.delete(k)));
      return { ...f, permissions: s };
    });

  const save = useMutation({
    mutationFn: () => {
      const body = {
        nameAr: form.nameAr,
        nameEn: form.nameEn,
        maxDiscountPercent: form.maxDiscountPercent || null,
        permissions: [...form.permissions],
      };
      return role ? api.patch(`/roles/${role.id}`, body) : api.post('/roles', body);
    },
    onSuccess: () => {
      toast.success(t('common.saved'));
      onSaved();
      onClose();
    },
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setErrors({});
    save.mutate();
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{role ? t('roles.editTitle') : t('roles.new')}</DialogTitle>
          <DialogDescription>{t('roles.subtitle')}</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="grid gap-5">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label={t('roles.nameAr')} error={errors.nameAr}>
              <Input value={form.nameAr} onChange={(e) => setForm({ ...form, nameAr: e.target.value })} required />
            </Field>
            <Field label={t('roles.nameEn')} error={errors.nameEn}>
              <Input dir="ltr" value={form.nameEn} onChange={(e) => setForm({ ...form, nameEn: e.target.value })} required />
            </Field>
            <Field label={t('roles.maxDiscount')} error={errors.maxDiscountPercent}>
              <Input dir="ltr" inputMode="decimal" value={form.maxDiscountPercent} onChange={(e) => setForm({ ...form, maxDiscountPercent: e.target.value })} />
            </Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            {grouped.map(([module, perms]) => {
              const all = perms.every((p) => form.permissions.has(p.key));
              return (
                <div key={module} className="rounded-lg border border-stone-200 p-3">
                  <label className="mb-2 flex items-center gap-2 text-sm font-semibold text-gold">
                    <Checkbox checked={all} onChange={(e) => toggle(perms.map((p) => p.key), e.target.checked)} />
                    {t(`modules.${module}`)}
                  </label>
                  <div className="grid gap-1.5 ps-6">
                    {perms.map((p) => (
                      <label key={p.key} className="flex items-center gap-2 text-sm">
                        <Checkbox checked={form.permissions.has(p.key)} onChange={(e) => toggle([p.key], e.target.checked)} />
                        {locale === 'ar' ? p.nameAr : p.nameEn}
                      </label>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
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
