import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Archive, Pencil, Plus } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Card, CardContent, CardHeader, CardTitle, Field, Input } from '@/components/ui/primitives';
import type { Locale } from '@/i18n';
import { useBrands, useCategories } from './hooks';
import { nameOf, type Named } from './types';

type Editing = { kind: 'category' | 'brand'; item?: Named; parentId?: string } | null;

export function TaxonomyPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const { can } = useAuth();
  const categories = useCategories();
  const brands = useBrands();
  const [editing, setEditing] = useState<Editing>(null);

  const archive = useMutation({
    mutationFn: ({ kind, id }: { kind: 'category' | 'brand'; id: string }) => api.post(`/${kind === 'brand' ? 'brands' : 'categories'}/${id}/archive`),
    onSuccess: (_r, v) => {
      toast.success(t('common.saved'));
      void qc.invalidateQueries({ queryKey: [v.kind === 'brand' ? 'brands' : 'categories'] });
    },
    onError: (e) => errorToast(e, t('catalog.archiveInUse')),
  });

  const actions = (kind: 'category' | 'brand', item: Named) =>
    can('products.update') && (
      <span className="flex gap-1">
        <Button size="icon" variant="ghost" title={t('common.edit')} onClick={() => setEditing({ kind, item })}>
          <Pencil />
        </Button>
        <Button size="icon" variant="ghost" title={t('catalog.archive')} onClick={() => archive.mutate({ kind, id: item.id })}>
          <Archive />
        </Button>
      </span>
    );

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader title={t('catalog.taxonomy')} />
      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader className="flex-row items-center justify-between">
            <CardTitle>{t('catalog.categories')}</CardTitle>
            {can('products.create') && (
              <Button size="sm" variant="outline" onClick={() => setEditing({ kind: 'category' })}>
                <Plus />
                {t('catalog.newCategory')}
              </Button>
            )}
          </CardHeader>
          <CardContent className="grid gap-2">
            {categories.data?.map((c) => (
              <div key={c.id} className="rounded-lg border border-stone-200">
                <div className="flex items-center justify-between px-3 py-2">
                  <Link to={`/products?categoryId=${c.id}`} className="font-medium hover:underline">
                    {nameOf(c, locale)} <span className="text-xs font-normal text-stone-500">({c.productCount})</span>
                  </Link>
                  <span className="flex items-center gap-1">
                    {can('products.create') && (
                      <Button size="sm" variant="ghost" onClick={() => setEditing({ kind: 'category', parentId: c.id })}>
                        <Plus />
                        {t('catalog.newSubcategory')}
                      </Button>
                    )}
                    {actions('category', c)}
                  </span>
                </div>
                {c.children.length > 0 && (
                  <div className="border-t border-stone-200 py-1">
                    {c.children.map((s) => (
                      <div key={s.id} className="flex items-center justify-between py-1 pe-3 ps-8 text-sm">
                        <Link to={`/products?categoryId=${s.id}`} className="hover:underline">
                          {nameOf(s, locale)} <span className="text-xs text-stone-500">({s.productCount})</span>
                        </Link>
                        {actions('category', s)}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
            {categories.data?.length === 0 && <p className="text-sm text-stone-500">{t('common.none')}</p>}
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex-row items-center justify-between">
            <CardTitle>{t('catalog.brands')}</CardTitle>
            {can('products.create') && (
              <Button size="sm" variant="outline" onClick={() => setEditing({ kind: 'brand' })}>
                <Plus />
                {t('catalog.newBrand')}
              </Button>
            )}
          </CardHeader>
          <CardContent className="grid gap-1">
            {brands.data?.map((b) => (
              <div key={b.id} className="flex items-center justify-between rounded-md px-3 py-1.5 hover:bg-tint/20">
                <Link to={`/products?brandId=${b.id}`} className="hover:underline">
                  {nameOf(b, locale)} <span className="text-xs text-stone-500">({b.productCount})</span>
                </Link>
                {actions('brand', b)}
              </div>
            ))}
            {brands.data?.length === 0 && <p className="text-sm text-stone-500">{t('common.none')}</p>}
          </CardContent>
        </Card>
      </div>
      {editing && <TaxonomyDialog editing={editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

function TaxonomyDialog({ editing, onClose }: { editing: NonNullable<Editing>; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [nameAr, setNameAr] = useState(editing.item?.nameAr ?? '');
  const [nameEn, setNameEn] = useState(editing.item?.nameEn ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const base = editing.kind === 'brand' ? '/brands' : '/categories';
  const save = useMutation({
    mutationFn: () =>
      editing.item
        ? api.patch(`${base}/${editing.item.id}`, { nameAr, nameEn: nameEn || null })
        : api.post(base, { nameAr, nameEn: nameEn || null, ...(editing.parentId ? { parentId: editing.parentId } : {}) }),
    onSuccess: () => {
      toast.success(t('common.saved'));
      void qc.invalidateQueries({ queryKey: [editing.kind === 'brand' ? 'brands' : 'categories'] });
      onClose();
    },
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });
  const title = editing.item ? t('common.edit') : editing.kind === 'brand' ? t('catalog.newBrand') : editing.parentId ? t('catalog.newSubcategory') : t('catalog.newCategory');
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Field label={t('form.arabic')} error={errors.nameAr}>
            <Input autoFocus value={nameAr} onChange={(e) => setNameAr(e.target.value)} required />
          </Field>
          <Field label={t('form.english')}>
            <Input dir="ltr" value={nameEn} onChange={(e) => setNameEn(e.target.value)} />
          </Field>
          <DialogFooter>
            <Button type="submit" disabled={save.isPending}>
              {t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
