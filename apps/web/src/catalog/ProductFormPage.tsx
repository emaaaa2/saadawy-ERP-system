import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2, X } from 'lucide-react';
import { useEffect, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import { priceFromProfit, profitFromPrice } from '@saadawy/shared';
import { api } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Card, CardContent, CardHeader, CardTitle, Checkbox, Field, Input, Label, Select } from '@/components/ui/primitives';
import type { Locale } from '@/i18n';
import { cn } from '@/lib/utils';
import { useBrands, useCategories, useProduct } from './hooks';
import { nameOf, type AttributeType, type Product } from './types';

const ATTRS: AttributeType[] = ['COLOR', 'SHADE', 'FLAVOR', 'SIZE'];

interface OpeningRow {
  quantity: string;
  unitCost: string;
  batchNumber: string;
  expiryDate: string;
}
interface VariantDraft {
  key: string;
  attrs: Record<AttributeType, string>;
  colorHex: string;
  salePrice: string;
  barcodes: string[];
  opening: OpeningRow[];
}

const emptyVariant = (): VariantDraft => ({
  key: crypto.randomUUID(),
  attrs: { COLOR: '', SHADE: '', FLAVOR: '', SIZE: '', OTHER: '' },
  colorHex: '',
  salePrice: '',
  barcodes: [],
  opening: [],
});

const textFields = ['description', 'ingredients', 'usage', 'specs'] as const;

function isNum(v: string) {
  return /^\d+(\.\d+)?$/.test(v.trim());
}

/** Barcode "chips": scan or type, Enter adds (R06/R07: several barcodes per item). */
function BarcodeInput({ values, onChange, placeholder }: { values: string[]; onChange: (v: string[]) => void; placeholder?: string }) {
  const [text, setText] = useState('');
  const add = () => {
    const v = text.trim();
    if (v && !values.includes(v)) onChange([...values, v]);
    setText('');
  };
  return (
    <div className="flex min-h-9 flex-wrap items-center gap-1 rounded-md border border-stone-300 bg-surface px-2 py-1">
      {values.map((b) => (
        <span key={b} dir="ltr" className="inline-flex items-center gap-1 rounded bg-tint/60 px-2 py-0.5 text-xs tabular">
          {b}
          <button type="button" onClick={() => onChange(values.filter((x) => x !== b))} aria-label="remove">
            <X className="size-3" />
          </button>
        </span>
      ))}
      <input
        dir="ltr"
        value={text}
        placeholder={values.length ? '' : placeholder}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
          if (e.key === 'Enter' || e.key === ',') {
            e.preventDefault();
            add();
          }
        }}
        onBlur={add}
        className="min-w-32 flex-1 bg-transparent text-sm outline-none"
      />
    </div>
  );
}

function QuickAdd({ kind, parentId, onCreated }: { kind: 'category' | 'subcategory' | 'brand'; parentId?: string; onCreated: (id: string) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [nameAr, setNameAr] = useState('');
  const [nameEn, setNameEn] = useState('');
  const create = useMutation({
    mutationFn: () => api.post<{ id: string }>(kind === 'brand' ? '/brands' : '/categories', { nameAr, nameEn: nameEn || undefined, ...(kind === 'subcategory' ? { parentId } : {}) }),
    onSuccess: async (r) => {
      await qc.invalidateQueries({ queryKey: [kind === 'brand' ? 'brands' : 'categories'] });
      onCreated(r.id);
      setOpen(false);
      setNameAr('');
      setNameEn('');
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <>
      <Button type="button" variant="outline" size="icon" title={t('form.quickAdd')} disabled={kind === 'subcategory' && !parentId} onClick={() => setOpen(true)}>
        <Plus />
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t(kind === 'brand' ? 'catalog.newBrand' : kind === 'category' ? 'catalog.newCategory' : 'catalog.newSubcategory')}</DialogTitle>
          </DialogHeader>
          <div className="grid gap-3">
            <Field label={t('form.arabic')}>
              <Input autoFocus value={nameAr} onChange={(e) => setNameAr(e.target.value)} />
            </Field>
            <Field label={t('form.english')}>
              <Input dir="ltr" value={nameEn} onChange={(e) => setNameEn(e.target.value)} />
            </Field>
          </div>
          <DialogFooter>
            <Button type="button" disabled={!nameAr.trim() || create.isPending} onClick={() => create.mutate()}>
              {t('common.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function Section({ title, children, className }: { title: string; children: ReactNode; className?: string }) {
  return (
    <Card className={className}>
      <CardHeader>
        <CardTitle className="text-base text-gold">{title}</CardTitle>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

export function ProductFormPage() {
  const { id } = useParams();
  const editing = !!id;
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { can } = useAuth();
  const existing = useProduct(id);
  const categories = useCategories();
  const brands = useBrands();
  const canPrice = !editing || can('products.change_price');

  const [f, setF] = useState({
    nameAr: '',
    nameEn: '',
    categoryId: '',
    subcategoryId: '',
    brandId: '',
    purchaseCost: '',
    profitPercent: '',
    salePrice: '',
    minStock: '0',
    maxDiscountPercent: '0',
    tracksExpiry: false,
    warrantyMonths: '',
    active: true,
    publishOnWebsite: false,
    descriptionAr: '',
    descriptionEn: '',
    ingredientsAr: '',
    ingredientsEn: '',
    usageAr: '',
    usageEn: '',
    specsAr: '',
    specsEn: '',
    internalNotes: '',
  });
  const [hasVariants, setHasVariants] = useState(false);
  const [variants, setVariants] = useState<VariantDraft[]>([emptyVariant()]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [lang, setLang] = useState<'Ar' | 'En'>('Ar');

  // Load the product into the form when editing.
  useEffect(() => {
    const p = existing.data;
    if (!p) return;
    setF({
      nameAr: p.nameAr,
      nameEn: p.nameEn ?? '',
      categoryId: p.category?.id ?? '',
      subcategoryId: p.subcategory?.id ?? '',
      brandId: p.brand?.id ?? '',
      purchaseCost: p.variants[0]?.avgCost ? Number(p.variants[0].avgCost).toFixed(2) : '',
      profitPercent: p.variants[0]?.profitPercent ?? '',
      salePrice: p.salePrice,
      minStock: String(p.minStock),
      maxDiscountPercent: p.maxDiscountPercent,
      tracksExpiry: p.tracksExpiry,
      warrantyMonths: p.warrantyMonths ? String(p.warrantyMonths) : '',
      active: p.status === 'ACTIVE',
      publishOnWebsite: p.publishOnWebsite,
      descriptionAr: p.descriptionAr ?? '',
      descriptionEn: p.descriptionEn ?? '',
      ingredientsAr: p.ingredientsAr ?? '',
      ingredientsEn: p.ingredientsEn ?? '',
      usageAr: p.usageAr ?? '',
      usageEn: p.usageEn ?? '',
      specsAr: p.specsAr ?? '',
      specsEn: p.specsEn ?? '',
      internalNotes: p.internalNotes ?? '',
    });
  }, [existing.data]);

  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((s) => ({ ...s, [k]: v }));

  // Two-way pricing (R06).
  const onCost = (v: string) =>
    setF((s) => ({ ...s, purchaseCost: v, salePrice: isNum(v) && isNum(s.profitPercent) && !editing ? priceFromProfit(v, s.profitPercent).toFixed(2) : s.salePrice }));
  const onProfit = (v: string) => setF((s) => ({ ...s, profitPercent: v, salePrice: isNum(v) && isNum(s.purchaseCost) ? priceFromProfit(s.purchaseCost, v).toFixed(2) : s.salePrice }));
  const onPrice = (v: string) =>
    setF((s) => ({ ...s, salePrice: v, profitPercent: isNum(v) && isNum(s.purchaseCost) ? profitFromPrice(s.purchaseCost, v)?.toFixed(2) ?? '' : s.profitPercent }));

  const subcategories = categories.data?.find((c) => c.id === f.categoryId)?.children ?? [];
  const updVariant = (key: string, patch: Partial<VariantDraft>) => setVariants((vs) => vs.map((v) => (v.key === key ? { ...v, ...patch } : v)));

  const save = useMutation({
    mutationFn: async () => {
      const common = {
        nameAr: f.nameAr,
        nameEn: f.nameEn || null,
        categoryId: f.categoryId || null,
        subcategoryId: f.subcategoryId || null,
        brandId: f.brandId || null,
        minStock: Number(f.minStock || 0),
        maxDiscountPercent: f.maxDiscountPercent || '0',
        tracksExpiry: f.tracksExpiry,
        warrantyMonths: f.warrantyMonths ? Number(f.warrantyMonths) : null,
        status: f.active ? 'ACTIVE' : 'INACTIVE',
        publishOnWebsite: f.publishOnWebsite,
        descriptionAr: f.descriptionAr,
        descriptionEn: f.descriptionEn,
        ingredientsAr: f.ingredientsAr,
        ingredientsEn: f.ingredientsEn,
        usageAr: f.usageAr,
        usageEn: f.usageEn,
        specsAr: f.specsAr,
        specsEn: f.specsEn,
        internalNotes: f.internalNotes,
      };
      if (editing) {
        const body: Record<string, unknown> = { ...common, version: existing.data!.version };
        if (canPrice && f.salePrice !== existing.data!.salePrice) body.salePrice = f.salePrice;
        return api.patch<Product>(`/products/${id}`, body);
      }
      const list = hasVariants ? variants : variants.slice(0, 1);
      return api.post<Product>('/products', {
        ...common,
        purchaseCost: f.purchaseCost || '0',
        salePrice: f.salePrice || undefined,
        profitPercent: f.salePrice ? undefined : f.profitPercent || undefined,
        variants: list.map((v) => ({
          attributes: hasVariants
            ? ATTRS.filter((a) => v.attrs[a].trim()).map((a) => ({ type: a, valueAr: v.attrs[a].trim() }))
            : [],
          colorHex: hasVariants && v.colorHex ? v.colorHex : null,
          salePrice: hasVariants && v.salePrice ? v.salePrice : null,
          barcodes: v.barcodes,
          openingStock: v.opening
            .filter((o) => Number(o.quantity) > 0)
            .map((o) => ({
              quantity: Number(o.quantity),
              unitCost: o.unitCost || undefined,
              batchNumber: o.batchNumber || undefined,
              expiryDate: o.expiryDate || null,
            })),
        })),
      });
    },
    onSuccess: (p) => {
      toast.success(editing ? t('common.saved') : t('form.created', { code: p.code }));
      void qc.invalidateQueries({ queryKey: ['products'] });
      qc.setQueryData(['product', p.id], p);
      navigate(`/products/${p.id}`);
    },
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setErrors({});
    save.mutate();
  };

  if (editing && existing.isPending) return <p className="p-6 text-sm text-stone-500">{t('common.loading')}</p>;

  return (
    <form onSubmit={submit} className="mx-auto grid max-w-6xl gap-4">
      <PageHeader
        title={editing ? `${t('catalog.editProduct')} — ${existing.data?.code}` : t('catalog.newProduct')}
        subtitle={editing ? nameOf(existing.data!, locale) : t('form.codeAuto')}
        actions={
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={() => navigate(-1)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={save.isPending}>
              {t('common.save')}
            </Button>
          </div>
        }
      />

      <div className="grid gap-4 lg:grid-cols-3">
        <Section title={t('form.basics')} className="lg:col-span-2">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={t('form.nameAr')} error={errors.nameAr}>
              <Input value={f.nameAr} onChange={(e) => set('nameAr', e.target.value)} required autoFocus />
            </Field>
            <Field label={t('form.nameEn')} error={errors.nameEn}>
              <Input dir="ltr" value={f.nameEn} onChange={(e) => set('nameEn', e.target.value)} />
            </Field>
            <Field label={t('catalog.category')} error={errors.categoryId}>
              <div className="flex gap-2">
                <Select value={f.categoryId} onChange={(e) => setF((s) => ({ ...s, categoryId: e.target.value, subcategoryId: '' }))}>
                  <option value="">—</option>
                  {categories.data?.map((c) => (
                    <option key={c.id} value={c.id}>
                      {nameOf(c, locale)}
                    </option>
                  ))}
                </Select>
                <QuickAdd kind="category" onCreated={(cid) => setF((s) => ({ ...s, categoryId: cid, subcategoryId: '' }))} />
              </div>
            </Field>
            <Field label={t('catalog.subcategory')} error={errors.subcategoryId}>
              <div className="flex gap-2">
                <Select value={f.subcategoryId} disabled={!f.categoryId} onChange={(e) => set('subcategoryId', e.target.value)}>
                  <option value="">—</option>
                  {subcategories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {nameOf(c, locale)}
                    </option>
                  ))}
                </Select>
                <QuickAdd kind="subcategory" parentId={f.categoryId || undefined} onCreated={(sid) => set('subcategoryId', sid)} />
              </div>
            </Field>
            <Field label={t('catalog.brand')} error={errors.brandId}>
              <div className="flex gap-2">
                <Select value={f.brandId} onChange={(e) => set('brandId', e.target.value)}>
                  <option value="">—</option>
                  {brands.data?.map((b) => (
                    <option key={b.id} value={b.id}>
                      {nameOf(b, locale)}
                    </option>
                  ))}
                </Select>
                <QuickAdd kind="brand" onCreated={(bid) => set('brandId', bid)} />
              </div>
            </Field>
            <Field label={t('form.warranty')}>
              <Input type="number" min={0} dir="ltr" value={f.warrantyMonths} onChange={(e) => set('warrantyMonths', e.target.value)} />
            </Field>
            <div className="flex flex-wrap gap-x-6 gap-y-2 sm:col-span-2">
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={f.active} onChange={(e) => set('active', e.target.checked)} />
                {t('form.active')}
              </label>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={f.publishOnWebsite} onChange={(e) => set('publishOnWebsite', e.target.checked)} />
                {t('form.publish')}
              </label>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={f.tracksExpiry} onChange={(e) => set('tracksExpiry', e.target.checked)} />
                {t('form.tracksExpiry')}
              </label>
            </div>
          </div>
        </Section>

        <Section title={t('form.pricing')}>
          <div className="grid gap-4">
            <Field label={t('form.purchaseCost')} error={errors.purchaseCost} hint={editing ? t('catalog.cost') : undefined}>
              <Input dir="ltr" inputMode="decimal" value={f.purchaseCost} disabled={editing} onChange={(e) => onCost(e.target.value)} />
            </Field>
            <Field label={t('form.profitPercent')} error={errors.profitPercent}>
              <Input dir="ltr" inputMode="decimal" value={f.profitPercent} disabled={!canPrice} onChange={(e) => onProfit(e.target.value)} />
            </Field>
            <Field label={t('form.salePrice')} error={errors.salePrice} hint={t('form.pricingHint')}>
              <Input dir="ltr" inputMode="decimal" value={f.salePrice} disabled={!canPrice} onChange={(e) => onPrice(e.target.value)} required />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label={t('form.minStock')} error={errors.minStock}>
                <Input type="number" min={0} dir="ltr" value={f.minStock} onChange={(e) => set('minStock', e.target.value)} />
              </Field>
              <Field label={t('form.maxDiscount')} error={errors.maxDiscountPercent}>
                <Input dir="ltr" inputMode="decimal" value={f.maxDiscountPercent} onChange={(e) => set('maxDiscountPercent', e.target.value)} />
              </Field>
            </div>
          </div>
        </Section>
      </div>

      {!editing && (
        <Section title={t('catalog.variants')}>
          <label className="mb-1 flex items-center gap-2 text-sm font-medium">
            <Checkbox checked={hasVariants} onChange={(e) => setHasVariants(e.target.checked)} />
            {t('form.hasVariants')}
          </label>
          <p className="mb-4 text-xs text-stone-500">{t('form.variantsHint')}</p>
          {errors.variants && <p className="mb-2 text-xs text-red-700">{errors.variants}</p>}
          <div className="grid gap-3">
            {(hasVariants ? variants : variants.slice(0, 1)).map((v, i) => (
              <div key={v.key} className="rounded-lg border border-stone-200 p-3">
                {hasVariants && (
                  <div className="mb-3 flex items-center justify-between">
                    <span className="text-sm font-semibold">{t('form.variantN', { n: i + 1 })}</span>
                    {variants.length > 1 && (
                      <Button type="button" variant="ghost" size="sm" onClick={() => setVariants((vs) => vs.filter((x) => x.key !== v.key))}>
                        <Trash2 className="text-red-700" />
                        {t('form.removeVariant')}
                      </Button>
                    )}
                  </div>
                )}
                {hasVariants && (
                  <div className="mb-3 grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
                    {ATTRS.map((a) => (
                      <Field key={a} label={t(`attr.${a}`)}>
                        <Input value={v.attrs[a]} onChange={(e) => updVariant(v.key, { attrs: { ...v.attrs, [a]: e.target.value } })} />
                      </Field>
                    ))}
                    <Field label={t('form.swatch')}>
                      <Input type="color" className="h-9 p-1" value={v.colorHex || '#c2417a'} onChange={(e) => updVariant(v.key, { colorHex: e.target.value })} />
                    </Field>
                    <Field label={t('form.priceOverride')}>
                      <Input dir="ltr" inputMode="decimal" value={v.salePrice} onChange={(e) => updVariant(v.key, { salePrice: e.target.value })} />
                    </Field>
                  </div>
                )}
                <div className="grid gap-3 lg:grid-cols-2">
                  <div className="grid gap-1.5">
                    <Label>{t('form.barcodes')}</Label>
                    <BarcodeInput values={v.barcodes} onChange={(b) => updVariant(v.key, { barcodes: b })} placeholder="6223…" />
                    <p className="text-xs text-stone-500">{t('form.barcodesHint')}</p>
                  </div>
                  <div className="grid gap-1.5">
                    <Label>{t('form.openingStock')}</Label>
                    {v.opening.map((o, oi) => {
                      const upd = (patch: Partial<OpeningRow>) => updVariant(v.key, { opening: v.opening.map((x, j) => (j === oi ? { ...x, ...patch } : x)) });
                      return (
                        <div key={oi} className={cn('grid gap-2', f.tracksExpiry ? 'grid-cols-[1fr_1fr_1fr_1.3fr_auto]' : 'grid-cols-[1fr_1fr_auto]')}>
                          <Input type="number" min={1} dir="ltr" placeholder={t('catalog.quantity')} value={o.quantity} onChange={(e) => upd({ quantity: e.target.value })} />
                          <Input dir="ltr" inputMode="decimal" placeholder={t('catalog.unitCost')} value={o.unitCost} onChange={(e) => upd({ unitCost: e.target.value })} />
                          {f.tracksExpiry && (
                            <>
                              <Input dir="ltr" placeholder={t('form.batchNumber')} value={o.batchNumber} onChange={(e) => upd({ batchNumber: e.target.value })} required />
                              <Input type="date" dir="ltr" value={o.expiryDate} onChange={(e) => upd({ expiryDate: e.target.value })} required />
                            </>
                          )}
                          <Button type="button" variant="ghost" size="icon" onClick={() => updVariant(v.key, { opening: v.opening.filter((_, j) => j !== oi) })}>
                            <X />
                          </Button>
                        </div>
                      );
                    })}
                    {(f.tracksExpiry || v.opening.length === 0) && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="justify-self-start"
                        onClick={() => updVariant(v.key, { opening: [...v.opening, { quantity: '', unitCost: '', batchNumber: '', expiryDate: '' }] })}
                      >
                        <Plus />
                        {f.tracksExpiry ? t('form.addOpening') : t('form.openingStock')}
                      </Button>
                    )}
                    <p className="text-xs text-stone-500">{t('form.openingHint')}</p>
                  </div>
                </div>
              </div>
            ))}
            {hasVariants && (
              <Button type="button" variant="secondary" className="justify-self-start" onClick={() => setVariants((vs) => [...vs, emptyVariant()])}>
                <Plus />
                {t('form.addVariantRow')}
              </Button>
            )}
          </div>
        </Section>
      )}

      <Section title={t('form.details')}>
        <div className="mb-3 flex gap-1">
          {(['Ar', 'En'] as const).map((l) => (
            <Button key={l} type="button" size="sm" variant={lang === l ? 'default' : 'outline'} onClick={() => setLang(l)}>
              {t(l === 'Ar' ? 'form.arabic' : 'form.english')}
            </Button>
          ))}
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          {textFields.map((k) => {
            const key = `${k}${lang}` as keyof typeof f;
            return (
              <Field key={key} label={t(`form.${k}`)}>
                <textarea
                  dir={lang === 'En' ? 'ltr' : 'rtl'}
                  rows={3}
                  className="w-full rounded-md border border-stone-300 bg-surface px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold"
                  value={f[key] as string}
                  onChange={(e) => set(key, e.target.value as never)}
                />
              </Field>
            );
          })}
          <div className="md:col-span-2">
            <Field label={t('form.internalNotes')}>
              <textarea
                rows={2}
                className="w-full rounded-md border border-stone-300 bg-surface px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold"
                value={f.internalNotes}
                onChange={(e) => set('internalNotes', e.target.value)}
              />
            </Field>
          </div>
        </div>
      </Section>
    </form>
  );
}
