import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Archive, ArchiveRestore, Barcode, ImagePlus, Pencil, Plus, Printer, Scale, Star, Trash2, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import { api, ApiError } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { ConfirmDialog, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import type { Locale } from '@/i18n';
import { AdjustmentDialog } from '@/inventory/AdjustmentDialog';
import { fileUrl, formatDate, formatMoney } from '@/lib/format';
import { formatDateTime } from '@/i18n';
import { cn } from '@/lib/utils';
import { useProduct } from './hooks';
import { nameOf, variantLabel, type AttributeType, type Page, type Product, type Variant } from './types';

type Tab = 'overview' | 'images' | 'batches' | 'movements' | 'prices';

export function ProductDetailPage() {
  const { id } = useParams();
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { can } = useAuth();
  const product = useProduct(id);
  const [tab, setTab] = useState<Tab>('overview');
  const [editVariant, setEditVariant] = useState<Variant | 'new' | null>(null);
  const [barcodeFor, setBarcodeFor] = useState<Variant | null>(null);
  const [archiving, setArchiving] = useState(false);
  const [adjusting, setAdjusting] = useState(false);

  const refresh = (p?: Product) => {
    if (p) qc.setQueryData(['product', id], p);
    else void qc.invalidateQueries({ queryKey: ['product', id] });
    void qc.invalidateQueries({ queryKey: ['products'] });
  };

  const archive = useMutation({
    mutationFn: () => api.post<Product>(`/products/${id}/${product.data?.status === 'ARCHIVED' ? 'restore' : 'archive'}`),
    onSuccess: (p) => {
      refresh(p);
      setArchiving(false);
      toast.success(t('common.saved'));
    },
    onError: (e) => {
      setArchiving(false);
      errorToast(e, t('common.error'));
    },
  });

  const removeBarcode = useMutation({
    mutationFn: (bid: string) => api.delete<Product>(`/barcodes/${bid}`),
    onSuccess: (p) => refresh(p),
    onError: (e) => errorToast(e, t('common.error')),
  });

  if (product.isPending) return <p className="p-6 text-sm text-stone-500">{t('common.loading')}</p>;
  if (product.isError || !product.data) return <p className="p-6 text-sm text-red-700">{t('common.error')}</p>;
  const p = product.data;
  const showCost = p.variants[0]?.avgCost !== undefined;
  const primary = p.images.find((i) => i.isPrimary) ?? p.images[0];

  const tabs: { key: Tab; label: string; show: boolean }[] = [
    { key: 'overview', label: t('catalog.overview'), show: true },
    { key: 'images', label: `${t('catalog.images')} (${p.images.length})`, show: true },
    { key: 'batches', label: t('catalog.batches'), show: p.tracksExpiry },
    { key: 'movements', label: t('catalog.movements'), show: can('inventory.view') },
    { key: 'prices', label: t('catalog.priceHistory'), show: true },
  ];

  return (
    <div className="mx-auto grid max-w-6xl gap-4">
      <PageHeader
        title={`${p.code} — ${nameOf(p, locale)}`}
        subtitle={[nameOf(p.brand, locale), nameOf(p.category, locale), nameOf(p.subcategory, locale)].filter(Boolean).join(' · ')}
        actions={
          <div className="flex flex-wrap gap-2">
            {can('barcodes.print') && (
              <Button variant="outline" asChild>
                <Link to={`/barcodes?product=${p.id}`}>
                  <Printer />
                  {t('catalog.printBarcodes')}
                </Link>
              </Button>
            )}
            {can('inventory.manage') && p.status !== 'ARCHIVED' && (
              <Button variant="outline" onClick={() => setAdjusting(true)}>
                <Scale />
                {t('catalog.adjustStock')}
              </Button>
            )}
            {can('products.update') && (
              <>
                <Button variant="outline" onClick={() => setArchiving(true)}>
                  {p.status === 'ARCHIVED' ? <ArchiveRestore /> : <Archive />}
                  {p.status === 'ARCHIVED' ? t('catalog.restore') : t('catalog.archive')}
                </Button>
                <Button onClick={() => navigate(`/products/${p.id}/edit`)}>
                  <Pencil />
                  {t('common.edit')}
                </Button>
              </>
            )}
          </div>
        }
      />

      <div className="grid gap-4 md:grid-cols-[180px_1fr]">
        <div className="aspect-square overflow-hidden rounded-xl border border-stone-200 bg-tint/30">
          {primary ? <img src={fileUrl(primary.path)!} alt="" className="size-full object-cover" /> : <div className="grid size-full place-items-center p-6"><img src="/brand/logo-trimmed.svg" alt="" className="w-full opacity-40 dark:hidden" /><img src="/brand/logo-trimmed-beige.svg" alt="" className="hidden w-full opacity-40 dark:block" /></div>}
        </div>
        <Card>
          <CardContent className="grid grid-cols-2 gap-4 pt-5 sm:grid-cols-4">
            {[
              [t('catalog.price'), formatMoney(p.salePrice, locale)],
              ...(showCost ? [[t('catalog.cost'), formatMoney(p.variants[0]!.avgCost!, locale)]] : []),
              [t('catalog.onHand'), String(p.onHand)],
              [t('catalog.available'), String(p.available)],
              [t('form.minStock'), String(p.minStock)],
              [t('form.maxDiscount'), `${p.maxDiscountPercent}%`],
            ].map(([k, v]) => (
              <div key={k}>
                <p className="text-xs text-stone-500">{k}</p>
                <p className="mt-1 font-semibold tabular">{v}</p>
              </div>
            ))}
            <div className="col-span-2 flex flex-wrap items-end gap-1 sm:col-span-4">
              <Badge tone={p.status === 'ACTIVE' ? 'success' : 'muted'}>
                {t(p.status === 'ACTIVE' ? 'catalog.statusActive' : p.status === 'INACTIVE' ? 'catalog.statusInactive' : 'catalog.statusArchived')}
              </Badge>
              {p.publishOnWebsite && <Badge>{t('catalog.published')}</Badge>}
              {p.tracksExpiry && <Badge tone="warning">{t('form.tracksExpiry')}</Badge>}
            </div>
          </CardContent>
        </Card>
      </div>

      <div className="flex gap-1 overflow-x-auto border-b border-stone-200">
        {tabs
          .filter((x) => x.show)
          .map((x) => (
            <button
              key={x.key}
              onClick={() => setTab(x.key)}
              className={cn('-mb-px shrink-0 whitespace-nowrap border-b-2 px-4 py-2 text-sm', tab === x.key ? 'border-gold font-semibold text-ink' : 'border-transparent text-stone-500 hover:text-ink')}
            >
              {x.label}
            </button>
          ))}
      </div>

      {tab === 'overview' && (
        <Card>
          <div className="flex items-center justify-between p-3">
            <p className="font-semibold">{t('catalog.variants')}</p>
            {can('products.update') && p.status !== 'ARCHIVED' && (
              <Button size="sm" variant="outline" onClick={() => setEditVariant('new')}>
                <Plus />
                {t('catalog.addVariant')}
              </Button>
            )}
          </div>
          <Table>
            <thead>
              <Tr className="hover:bg-transparent">
                <Th>{t('catalog.variant')}</Th>
                <Th>{t('catalog.barcodes')}</Th>
                <Th>{t('catalog.price')}</Th>
                {showCost && <Th>{t('catalog.cost')}</Th>}
                <Th>{t('catalog.onHand')}</Th>
                <Th>{t('catalog.reserved')}</Th>
                <Th>{t('catalog.available')}</Th>
                <Th />
              </Tr>
            </thead>
            <tbody>
              {p.variants.map((v) => (
                <Tr key={v.id} className={v.status !== 'ACTIVE' ? 'opacity-60' : ''}>
                  <Td>
                    <div className="flex items-center gap-2">
                      {v.colorHex && <span className="size-4 rounded-full border border-stone-300" style={{ background: v.colorHex }} />}
                      <span className="font-medium">{variantLabel(v, locale) || '—'}</span>
                      {v.status !== 'ACTIVE' && <Badge tone="muted">{t(v.status === 'INACTIVE' ? 'catalog.statusInactive' : 'catalog.statusArchived')}</Badge>}
                    </div>
                  </Td>
                  <Td>
                    <div className="flex flex-wrap gap-1">
                      {v.barcodes.map((b) => (
                        <span key={b.id} dir="ltr" className="inline-flex items-center gap-1 rounded bg-tint/50 px-2 py-0.5 text-xs tabular" title={t(`catalog.${b.kind === 'INTERNAL' ? 'internal' : b.kind === 'ORIGINAL' ? 'original' : 'extra'}`)}>
                          {b.kind === 'INTERNAL' && <Barcode className="size-3 text-gold" />}
                          {b.value}
                          {b.kind !== 'INTERNAL' && can('products.update') && (
                            <button onClick={() => removeBarcode.mutate(b.id)} title={t('catalog.removeBarcode')}>
                              <X className="size-3" />
                            </button>
                          )}
                        </span>
                      ))}
                      {can('products.update') && (
                        <button className="rounded border border-dashed border-stone-300 px-2 py-0.5 text-xs text-stone-500 hover:bg-tint/30" onClick={() => setBarcodeFor(v)}>
                          + {t('catalog.addBarcode')}
                        </button>
                      )}
                    </div>
                  </Td>
                  <Td className="whitespace-nowrap tabular">
                    {formatMoney(v.salePrice, locale)}
                    {v.priceOverride && <span className="ms-1 text-xs text-gold">({t('catalog.priceOverride')})</span>}
                  </Td>
                  {showCost && <Td className="tabular text-stone-500">{formatMoney(v.avgCost!, locale)}</Td>}
                  <Td className="tabular">{v.onHand}</Td>
                  <Td className="tabular text-stone-500">{v.reserved}</Td>
                  <Td className="tabular font-semibold">{v.available}</Td>
                  <Td>
                    {can('products.update') && (
                      <Button variant="ghost" size="icon" onClick={() => setEditVariant(v)} title={t('catalog.editVariant')}>
                        <Pencil />
                      </Button>
                    )}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
          <DetailsText p={p} />
        </Card>
      )}

      {tab === 'images' && <ImagesTab p={p} onChange={() => refresh()} />}
      {tab === 'batches' && <BatchesTab p={p} />}
      {tab === 'movements' && <MovementsTab productId={p.id} />}
      {tab === 'prices' && <PricesTab productId={p.id} />}

      {editVariant && <VariantDialog product={p} variant={editVariant === 'new' ? null : editVariant} onClose={() => setEditVariant(null)} onSaved={refresh} />}
      {barcodeFor && <BarcodeDialog variant={barcodeFor} onClose={() => setBarcodeFor(null)} onSaved={refresh} />}
      {adjusting && (
        <AdjustmentDialog
          initial={p.variants.filter((v) => v.status === 'ACTIVE').length === 1 ? [{ product: p, variant: p.variants.find((v) => v.status === 'ACTIVE')! }] : []}
          onClose={() => setAdjusting(false)}
          onDone={() => refresh()}
        />
      )}
      <ConfirmDialog
        open={archiving}
        onOpenChange={setArchiving}
        title={p.status === 'ARCHIVED' ? t('catalog.restore') : t('catalog.archive')}
        description={p.status === 'ARCHIVED' ? nameOf(p, locale) : t('catalog.archiveConfirm', { name: nameOf(p, locale) })}
        confirmLabel={t('common.yes')}
        cancelLabel={t('common.cancel')}
        destructive={p.status !== 'ARCHIVED'}
        pending={archive.isPending}
        onConfirm={() => archive.mutate()}
      />
    </div>
  );
}

function DetailsText({ p }: { p: Product }) {
  const { t, i18n } = useTranslation();
  const en = i18n.language === 'en';
  const rows = (['description', 'ingredients', 'usage', 'specs'] as const)
    .map((k) => [t(`form.${k}`), (en ? p[`${k}En`] || p[`${k}Ar`] : p[`${k}Ar`]) as string | null] as const)
    .filter(([, v]) => v);
  if (!rows.length && !p.internalNotes) return null;
  return (
    <div className="grid gap-3 border-t border-stone-200 p-4 text-sm md:grid-cols-2">
      {rows.map(([k, v]) => (
        <div key={k}>
          <p className="mb-1 text-xs font-semibold text-gold">{k}</p>
          <p className="whitespace-pre-line">{v}</p>
        </div>
      ))}
      {p.internalNotes && (
        <div className="md:col-span-2">
          <p className="mb-1 text-xs font-semibold text-gold">{t('form.internalNotes')}</p>
          <p className="whitespace-pre-line text-stone-600">{p.internalNotes}</p>
        </div>
      )}
    </div>
  );
}

const ATTRS: AttributeType[] = ['COLOR', 'SHADE', 'FLAVOR', 'SIZE'];

function VariantDialog({ product, variant, onClose, onSaved }: { product: Product; variant: Variant | null; onClose: () => void; onSaved: (p: Product) => void }) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const init = Object.fromEntries(ATTRS.map((a) => [a, variant?.attributes.find((x) => x.type === a)?.valueAr ?? ''])) as Record<AttributeType, string>;
  const [attrs, setAttrs] = useState(init);
  const [nameAr, setNameAr] = useState(variant?.nameAr ?? '');
  const [colorHex, setColorHex] = useState(variant?.colorHex ?? '');
  const [salePrice, setSalePrice] = useState(variant?.priceOverride ? variant.salePrice : '');
  const [status, setStatus] = useState<Variant['status']>(variant?.status ?? 'ACTIVE');
  const [barcode, setBarcode] = useState('');
  const [reason, setReason] = useState('');

  const save = useMutation({
    mutationFn: () => {
      const attributes = ATTRS.filter((a) => attrs[a].trim()).map((a) => ({ type: a, valueAr: attrs[a].trim() }));
      if (!variant) {
        return api.post<Product>(`/products/${product.id}/variants`, {
          nameAr: nameAr || null,
          attributes,
          colorHex: colorHex || null,
          salePrice: salePrice || null,
          barcodes: barcode ? [barcode] : [],
        });
      }
      return api.patch<Product>(`/variants/${variant.id}`, {
        nameAr: nameAr || null,
        attributes: variant.isDefault ? undefined : attributes,
        colorHex: colorHex || null,
        ...(can('products.change_price') ? { salePrice: salePrice || null } : {}),
        status,
        reason: reason || undefined,
      });
    },
    onSuccess: (p) => {
      toast.success(t('common.saved'));
      onSaved(p);
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{variant ? t('catalog.editVariant') : t('catalog.addVariant')}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          {!variant?.isDefault &&
            ATTRS.map((a) => (
              <Field key={a} label={t(`attr.${a}`)}>
                <Input value={attrs[a]} onChange={(e) => setAttrs({ ...attrs, [a]: e.target.value })} />
              </Field>
            ))}
          <Field label={t('catalog.name')}>
            <Input value={nameAr} onChange={(e) => setNameAr(e.target.value)} />
          </Field>
          <Field label={t('form.swatch')}>
            <Input type="color" className="h-9 p-1" value={colorHex || '#c2417a'} onChange={(e) => setColorHex(e.target.value)} />
          </Field>
          <Field label={t('form.priceOverride')} hint={`${t('catalog.price')}: ${product.salePrice}`}>
            <Input dir="ltr" inputMode="decimal" value={salePrice} disabled={!!variant && !can('products.change_price')} onChange={(e) => setSalePrice(e.target.value)} />
          </Field>
          {variant ? (
            <Field label={t('catalog.status')}>
              <Select value={status} onChange={(e) => setStatus(e.target.value as Variant['status'])}>
                <option value="ACTIVE">{t('catalog.statusActive')}</option>
                <option value="INACTIVE">{t('catalog.statusInactive')}</option>
                <option value="ARCHIVED">{t('catalog.statusArchived')}</option>
              </Select>
            </Field>
          ) : (
            <Field label={t('form.barcodes')} hint={t('form.barcodesHint')}>
              <Input dir="ltr" value={barcode} onChange={(e) => setBarcode(e.target.value)} />
            </Field>
          )}
          {variant && (
            <div className="sm:col-span-2">
              <Field label={t('catalog.reason')}>
                <Input value={reason} onChange={(e) => setReason(e.target.value)} />
              </Field>
            </div>
          )}
        </div>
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

function BarcodeDialog({ variant, onClose, onSaved }: { variant: Variant; onClose: () => void; onSaved: (p: Product) => void }) {
  const { t } = useTranslation();
  const [value, setValue] = useState('');
  const [kind, setKind] = useState<'ORIGINAL' | 'EXTRA'>('ORIGINAL');
  const [error, setError] = useState<string>();
  const save = useMutation({
    mutationFn: () => api.post<Product>(`/variants/${variant.id}/barcodes`, { value, kind }),
    onSuccess: (p) => {
      onSaved(p);
      onClose();
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{t('catalog.addBarcode')}</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Field label={t('form.barcodes')} error={error}>
            <Input autoFocus dir="ltr" value={value} onChange={(e) => setValue(e.target.value)} required />
          </Field>
          <Field label={t('catalog.type')}>
            <Select value={kind} onChange={(e) => setKind(e.target.value as 'ORIGINAL' | 'EXTRA')}>
              <option value="ORIGINAL">{t('catalog.original')}</option>
              <option value="EXTRA">{t('catalog.extra')}</option>
            </Select>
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

function ImagesTab({ p, onChange }: { p: Product; onChange: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const { can } = useAuth();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  const upload = async (file: File) => {
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const csrf = decodeURIComponent(document.cookie.split('; ').find((c) => c.startsWith('csrf='))?.slice(5) ?? '');
      const res = await fetch(`/api/v1/products/${p.id}/images`, { method: 'POST', body: fd, credentials: 'include', headers: { 'X-CSRF-Token': csrf } });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        toast.error(body?.error?.message ?? t('common.error'));
      } else onChange();
    } finally {
      setBusy(false);
    }
  };
  const action = useMutation({
    mutationFn: ({ kind, id, variantId }: { kind: 'primary' | 'delete' | 'variant'; id: string | null; variantId?: string }) =>
      kind === 'primary'
        ? api.post(`/product-images/${id}/primary`)
        : kind === 'delete'
          ? api.delete(`/product-images/${id}`)
          : api.post(`/variants/${variantId}/image`, { imageId: id }),
    onSuccess: onChange,
    onError: (e) => errorToast(e, t('common.error')),
  });

  return (
    <Card>
      <CardContent className="grid gap-4 pt-5">
        {can('products.update') && (
          <div>
            <input
              ref={input}
              type="file"
              accept="image/jpeg,image/png,image/webp"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void upload(f);
                e.target.value = '';
              }}
            />
            <Button variant="outline" disabled={busy} onClick={() => input.current?.click()}>
              <ImagePlus />
              {t('catalog.uploadImage')}
            </Button>
          </div>
        )}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-6">
          {p.images.map((img) => (
            <div key={img.id} className="group relative overflow-hidden rounded-lg border border-stone-200">
              <img src={fileUrl(img.path)!} alt="" className="aspect-square w-full object-cover" />
              {img.isPrimary && <Badge className="absolute start-1 top-1">{t('catalog.primary')}</Badge>}
              {can('products.update') && (
                <div className="absolute inset-x-0 bottom-0 flex justify-center gap-1 bg-black/50 p-1 opacity-0 transition-opacity group-hover:opacity-100">
                  {!img.isPrimary && (
                    <Button size="icon" variant="ghost" className="text-white" title={t('catalog.makePrimary')} onClick={() => action.mutate({ kind: 'primary', id: img.id })}>
                      <Star />
                    </Button>
                  )}
                  <Button size="icon" variant="ghost" className="text-white" title={t('common.delete')} onClick={() => action.mutate({ kind: 'delete', id: img.id })}>
                    <Trash2 />
                  </Button>
                </div>
              )}
            </div>
          ))}
        </div>
        {p.hasVariants && p.images.length > 0 && can('products.update') && (
          <div className="grid gap-2 sm:grid-cols-2">
            {p.variants.map((v) => (
              <Field key={v.id} label={`${t('catalog.variantImage')}: ${variantLabel(v, locale)}`}>
                <Select value={p.images.find((i) => i.path === v.imagePath)?.id ?? ''} onChange={(e) => action.mutate({ kind: 'variant', id: e.target.value || null, variantId: v.id })}>
                  <option value="">{t('catalog.none')}</option>
                  {p.images.map((i, n) => (
                    <option key={i.id} value={i.id}>
                      #{n + 1}
                    </option>
                  ))}
                </Select>
              </Field>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function BatchesTab({ p }: { p: Product }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const today = new Date().toISOString().slice(0, 10);
  return (
    <Card>
      <Table>
        <thead>
          <Tr className="hover:bg-transparent">
            <Th>{t('catalog.batch')}</Th>
            <Th>{t('catalog.variant')}</Th>
            <Th>{t('catalog.expiryDate')}</Th>
            <Th>{t('catalog.onHand')}</Th>
          </Tr>
        </thead>
        <tbody>
          {p.batches?.map((b) => (
            <Tr key={b.batchId}>
              <Td dir="ltr" className="text-start tabular">{b.batchNumber}</Td>
              <Td>{variantLabel(p.variants.find((v) => v.id === b.variantId)!, locale) || '—'}</Td>
              <Td>
                <Badge tone={b.expiryDate && b.expiryDate.slice(0, 10) < today ? 'danger' : 'muted'}>{formatDate(b.expiryDate, locale)}</Badge>
              </Td>
              <Td className="tabular">{b.onHand}</Td>
            </Tr>
          ))}
        </tbody>
      </Table>
      {!p.batches?.length && <p className="p-6 text-center text-sm text-stone-500">{t('catalog.noBatches')}</p>}
    </Card>
  );
}

interface MovementRow {
  id: string;
  createdAt: string;
  type: string;
  quantity: number;
  unitCost: string;
  balanceAfter: number;
  reason: string | null;
  userName: string | null;
  variant: { nameAr: string | null; seq: number };
  location: { name: string };
  batch: { batchNumber: string; expiryDate: string | null } | null;
}

function MovementsTab({ productId }: { productId: string }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const [page, setPage] = useState(1);
  const q = useQuery({
    queryKey: ['movements', productId, page],
    queryFn: ({ signal }) => api.get<Page<MovementRow>>(`/products/${productId}/movements?page=${page}&pageSize=50`, signal),
  });
  const pages = Math.max(1, Math.ceil((q.data?.total ?? 0) / 50));
  return (
    <Card>
      <Table>
        <thead>
          <Tr className="hover:bg-transparent">
            <Th>{t('catalog.date')}</Th>
            <Th>{t('catalog.type')}</Th>
            <Th>{t('catalog.variant')}</Th>
            <Th>{t('catalog.location')}</Th>
            <Th>{t('catalog.quantity')}</Th>
            <Th>{t('catalog.balanceAfter')}</Th>
            <Th>{t('catalog.batch')}</Th>
            <Th>{t('catalog.user')}</Th>
            <Th>{t('catalog.reason')}</Th>
          </Tr>
        </thead>
        <tbody>
          {q.data?.items.map((m) => (
            <Tr key={m.id}>
              <Td className="whitespace-nowrap tabular">{formatDateTime(m.createdAt, locale)}</Td>
              <Td>{t(`movement.${m.type}` as never)}</Td>
              <Td>{m.variant.nameAr ?? '—'}</Td>
              <Td className="text-stone-500">{m.location.name}</Td>
              <Td className={cn('font-semibold tabular', m.quantity > 0 ? 'text-sage' : 'text-red-700')} dir="ltr">
                {m.quantity > 0 ? `+${m.quantity}` : m.quantity}
              </Td>
              <Td className="tabular">{m.balanceAfter}</Td>
              <Td dir="ltr" className="text-start text-xs">{m.batch?.batchNumber ?? '—'}</Td>
              <Td>{m.userName ?? '—'}</Td>
              <Td className="max-w-56 truncate text-stone-500" title={m.reason ?? ''}>
                {m.reason ?? '—'}
              </Td>
            </Tr>
          ))}
        </tbody>
      </Table>
      <div className="flex items-center justify-between border-t border-stone-200 p-3 text-sm">
        <span className="text-stone-500">{t('common.page', { page, pages })}</span>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            {t('common.previous')}
          </Button>
          <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>
            {t('common.next')}
          </Button>
        </div>
      </div>
    </Card>
  );
}

function PricesTab({ productId }: { productId: string }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const q = useQuery({
    queryKey: ['price-history', productId],
    queryFn: ({ signal }) =>
      api.get<{ id: string; createdAt: string; oldPrice: string | null; newPrice: string; reason: string | null; userName: string | null; variant: { nameAr: string | null } }[]>(
        `/products/${productId}/price-history`,
        signal,
      ),
  });
  return (
    <Card>
      <Table>
        <thead>
          <Tr className="hover:bg-transparent">
            <Th>{t('catalog.date')}</Th>
            <Th>{t('catalog.variant')}</Th>
            <Th>{t('catalog.oldPrice')}</Th>
            <Th>{t('catalog.newPrice')}</Th>
            <Th>{t('catalog.user')}</Th>
            <Th>{t('catalog.reason')}</Th>
          </Tr>
        </thead>
        <tbody>
          {q.data?.map((h) => (
            <Tr key={h.id}>
              <Td className="whitespace-nowrap tabular">{formatDateTime(h.createdAt, locale)}</Td>
              <Td>{h.variant.nameAr ?? '—'}</Td>
              <Td className="tabular text-stone-500">{h.oldPrice ? formatMoney(h.oldPrice, locale) : '—'}</Td>
              <Td className="font-semibold tabular">{formatMoney(h.newPrice, locale)}</Td>
              <Td>{h.userName ?? '—'}</Td>
              <Td className="text-stone-500">{h.reason ?? '—'}</Td>
            </Tr>
          ))}
        </tbody>
      </Table>
    </Card>
  );
}
