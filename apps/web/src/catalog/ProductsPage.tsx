import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, ImageOff, Plus, Search, SlidersHorizontal, Tags, Upload, X } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, Checkbox, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import type { Locale } from '@/i18n';
import { download, fileUrl, formatDate, formatMoney } from '@/lib/format';
import { useBrands, useCategories } from './hooks';
import { ImportDialog } from './ImportDialog';
import { nameOf, type Page, type Product } from './types';

const FILTER_KEYS = ['q', 'categoryId', 'brandId', 'stock', 'flag', 'expiry', 'status', 'published', 'attribute', 'sort', 'page'] as const;
/** Filters behind "More filters": opened automatically when one of them is in use. */
const ADVANCED_KEYS = ['expiry', 'status', 'published', 'attribute'] as const;

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`h-8 shrink-0 rounded-full border px-3 text-sm transition-colors ${
        active ? 'border-olive bg-olive text-beige dark:border-gold dark:bg-gold dark:text-page' : 'border-stone-300 bg-surface text-stone-700 hover:bg-tint/40'
      }`}
    >
      {children}
    </button>
  );
}

export function StockBadge({ state, available }: { state?: string; available: number }) {
  const { t, i18n } = useTranslation();
  const tone = state === 'OUT' ? 'danger' : state === 'LOW' ? 'warning' : 'success';
  return (
    <Badge tone={tone} className="tabular">
      {new Intl.NumberFormat(i18n.language === 'ar' ? 'ar-EG' : 'en-GB').format(available)}
      {state === 'OUT' ? ` · ${t('catalog.stockOut')}` : state === 'LOW' ? ` · ${t('catalog.stockLow')}` : ''}
    </Badge>
  );
}

export function ProductsPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const navigate = useNavigate();
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState(params.get('q') ?? '');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkOpen, setBulkOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const categories = useCategories();
  const brands = useBrands();

  const filters = useMemo(() => Object.fromEntries(FILTER_KEYS.map((k) => [k, params.get(k) ?? ''])), [params]);
  const setFilter = (k: (typeof FILTER_KEYS)[number], v: string) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    if (k !== 'page') next.delete('page');
    setParams(next, { replace: true });
  };
  const showCost = can('products.view_cost');
  const [moreOpen, setMoreOpen] = useState(() => ADVANCED_KEYS.some((k) => params.get(k)));
  const activeCount = FILTER_KEYS.filter((k) => k !== 'page' && k !== 'sort' && filters[k]).length;
  const clearFilters = () => {
    setSearch('');
    setParams(new URLSearchParams(filters.sort ? { sort: filters.sort } : {}), { replace: true });
  };

  // Debounced search box → URL (so filters survive refresh and can be shared).
  useEffect(() => {
    const h = setTimeout(() => {
      if ((params.get('q') ?? '') !== search.trim()) setFilter('q', search.trim());
    }, 300);
    return () => clearTimeout(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  const qs = new URLSearchParams(Object.entries(filters).filter(([, v]) => v) as [string, string][]);
  qs.set('pageSize', '25');
  const list = useQuery({
    queryKey: ['products', qs.toString()],
    queryFn: ({ signal }) => api.get<Page<Product>>(`/products?${qs}`, signal),
    placeholderData: keepPreviousData,
  });
  const page = Number(filters.page || 1);
  const pages = Math.max(1, Math.ceil((list.data?.total ?? 0) / 25));
  const allIds = list.data?.items.map((p) => p.id) ?? [];
  const allChecked = allIds.length > 0 && allIds.every((id) => selected.has(id));

  const doExport = async (format: 'xlsx' | 'csv') => {
    try {
      await download(`/products-io/export?format=${format}`, `saadawy-products.${format}`);
    } catch {
      toast.error(t('common.error'));
    }
  };

  return (
    <div className="mx-auto max-w-7xl">
      <PageHeader
        title={t('catalog.products')}
        subtitle={list.data ? t('catalog.productsCount', { count: list.data.total }) : undefined}
        actions={
          <div className="flex flex-wrap gap-2">
            {can('products.import_export', 'products.create') && (
              <Button variant="outline" onClick={() => setImportOpen(true)}>
                <Upload />
                {t('catalog.import')}
              </Button>
            )}
            {can('products.import_export', 'data.export') && (
              <>
                <Button variant="outline" onClick={() => doExport('xlsx')}>
                  <Download />
                  {t('catalog.exportXlsx')}
                </Button>
                <Button variant="outline" onClick={() => doExport('csv')}>
                  <Download />
                  {t('catalog.exportCsv')}
                </Button>
              </>
            )}
            {can('products.create') && (
              <Button asChild>
                <Link to="/products/new">
                  <Plus />
                  {t('catalog.newProduct')}
                </Link>
              </Button>
            )}
          </div>
        }
      />

      <Card>
        <div className="grid gap-2 border-b border-stone-200 p-3 md:grid-cols-4 lg:grid-cols-6">
          <div className="relative md:col-span-2">
            <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-stone-400" />
            <Input className="ps-9" placeholder={t('catalog.scanOrSearch')} value={search} onChange={(e) => setSearch(e.target.value)} autoFocus />
          </div>
          <Select value={filters.categoryId} onChange={(e) => setFilter('categoryId', e.target.value)}>
            <option value="">{t('catalog.allCategories')}</option>
            {categories.data?.map((c) => [
              <option key={c.id} value={c.id}>
                {nameOf(c, locale)}
              </option>,
              ...c.children.map((s) => (
                <option key={s.id} value={s.id}>
                  {'  — '}
                  {nameOf(s, locale)}
                </option>
              )),
            ])}
          </Select>
          <Select value={filters.brandId} onChange={(e) => setFilter('brandId', e.target.value)}>
            <option value="">{t('catalog.allBrands')}</option>
            {brands.data?.map((b) => (
              <option key={b.id} value={b.id}>
                {nameOf(b, locale)}
              </option>
            ))}
          </Select>
          <Select value={filters.sort} onChange={(e) => setFilter('sort', e.target.value)}>
            <option value="">{t('catalog.sortNewest')}</option>
            <option value="code">{t('catalog.sortCodeAsc')}</option>
            <option value="name">{t('catalog.sortName')}</option>
            <option value="stock">{t('catalog.sortStockLow')}</option>
            <option value="-stock">{t('catalog.sortStockHigh')}</option>
            <option value="price">{t('catalog.sortPriceLow')}</option>
            <option value="-price">{t('catalog.sortPriceHigh')}</option>
            <option value="-updated">{t('catalog.sortUpdated')}</option>
          </Select>
          {moreOpen && (
            <>
              <Select value={filters.expiry} onChange={(e) => setFilter('expiry', e.target.value)}>
                <option value="">{t('catalog.expiryAll')}</option>
                <option value="EXPIRED">{t('catalog.expiryExpired')}</option>
                <option value="SOON">{t('catalog.expirySoon')}</option>
                <option value="OK">{t('catalog.expiryOk')}</option>
              </Select>
              <Select value={filters.status} onChange={(e) => setFilter('status', e.target.value)}>
                <option value="">{t('catalog.statusAllButArchived')}</option>
                <option value="ACTIVE">{t('catalog.statusActive')}</option>
                <option value="INACTIVE">{t('catalog.statusInactive')}</option>
                <option value="ARCHIVED">{t('catalog.statusArchived')}</option>
              </Select>
              <Select value={filters.published} onChange={(e) => setFilter('published', e.target.value)}>
                <option value="">{t('catalog.publishedAll')}</option>
                <option value="true">{t('catalog.publishedYes')}</option>
                <option value="false">{t('catalog.publishedNo')}</option>
              </Select>
              <Input
                key={filters.attribute}
                placeholder={t('catalog.attributeSearch')}
                defaultValue={filters.attribute}
                onBlur={(e) => setFilter('attribute', e.target.value.trim())}
              />
            </>
          )}
        </div>
        {/* One-tap filters: the everyday questions (what ran out, what is running low) and catalogue tidying. */}
        <div className="flex items-center gap-2 overflow-x-auto border-b border-stone-200 px-3 py-2">
          <Chip active={!filters.stock && !filters.flag} onClick={() => setParams(new URLSearchParams([...params].filter(([k]) => k !== 'stock' && k !== 'flag' && k !== 'page')), { replace: true })}>
            {t('common.all')}
          </Chip>
          {(['OUT', 'LOW', 'OK'] as const).map((s) => (
            <Chip key={s} active={filters.stock === s} onClick={() => setFilter('stock', filters.stock === s ? '' : s)}>
              {t(s === 'OUT' ? 'catalog.stockOut' : s === 'LOW' ? 'catalog.stockLow' : 'catalog.stockOk')}
            </Chip>
          ))}
          <span className="mx-1 h-5 w-px shrink-0 bg-stone-200" />
          {(['NO_BARCODE', ...(showCost ? (['NO_COST'] as const) : []), 'NO_IMAGE', 'VARIANTS'] as const).map((fl) => (
            <Chip key={fl} active={filters.flag === fl} onClick={() => setFilter('flag', filters.flag === fl ? '' : fl)}>
              {t({ NO_BARCODE: 'catalog.flagNoBarcode', NO_COST: 'catalog.flagNoCost', NO_IMAGE: 'catalog.flagNoImage', VARIANTS: 'catalog.flagVariants' }[fl])}
            </Chip>
          ))}
          <div className="ms-auto flex shrink-0 gap-1">
            <Button size="sm" variant="ghost" onClick={() => setMoreOpen(!moreOpen)}>
              <SlidersHorizontal />
              {t(moreOpen ? 'catalog.fewerFilters' : 'catalog.moreFilters')}
            </Button>
            {activeCount > 0 && (
              <Button size="sm" variant="ghost" onClick={clearFilters}>
                <X />
                {t('catalog.clearFilters')} ({activeCount})
              </Button>
            )}
          </div>
        </div>

        {selected.size > 0 && (
          <div className="flex items-center gap-3 border-b border-stone-200 bg-tint/30 px-3 py-2 text-sm">
            <span>{t('catalog.selected', { count: selected.size })}</span>
            <Button size="sm" variant="outline" onClick={() => setBulkOpen(true)}>
              <Tags />
              {t('catalog.bulkEdit')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
              {t('common.cancel')}
            </Button>
          </div>
        )}

        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th className="w-8">
                <Checkbox
                  checked={allChecked}
                  onChange={(e) => setSelected(e.target.checked ? new Set([...selected, ...allIds]) : new Set([...selected].filter((id) => !allIds.includes(id))))}
                />
              </Th>
              <Th className="w-12" />
              <Th>
                <button className="hover:underline" onClick={() => setFilter('sort', filters.sort === 'code' ? '-code' : 'code')}>
                  {t('catalog.code')}
                </button>
              </Th>
              <Th>
                <button className="hover:underline" onClick={() => setFilter('sort', 'name')}>
                  {t('catalog.name')}
                </button>
              </Th>
              <Th>{t('catalog.originalBarcode')}</Th>
              <Th>{t('catalog.brand')}</Th>
              <Th>{t('catalog.category')}</Th>
              {showCost && <Th>{t('form.purchaseCost')}</Th>}
              <Th>{t('catalog.price')}</Th>
              <Th>
                <button className="hover:underline" onClick={() => setFilter('sort', filters.sort === 'stock' ? '-stock' : 'stock')}>
                  {t('catalog.available')}
                </button>
              </Th>
              <Th>{t('catalog.minShort')}</Th>
              <Th>{t('catalog.expiry')}</Th>
              <Th>{t('catalog.status')}</Th>
            </Tr>
          </thead>
          <tbody>
            {list.data?.items.map((p) => {
              const img = p.images.find((i) => i.isPrimary) ?? p.images[0];
              const prices = [...new Set(p.variants.map((v) => v.salePrice))];
              const originals = p.variants.flatMap((v) => v.barcodes.filter((b) => b.kind !== 'INTERNAL').map((b) => b.value));
              const costs = [...new Set(p.variants.map((v) => v.avgCost).filter((c): c is string => c !== undefined))].sort((a, b) => Number(a) - Number(b));
              return (
                <Tr key={p.id} className="cursor-pointer" onClick={() => navigate(`/products/${p.id}`)}>
                  <Td onClick={(e) => e.stopPropagation()}>
                    <Checkbox
                      checked={selected.has(p.id)}
                      onChange={(e) => {
                        const s = new Set(selected);
                        if (e.target.checked) s.add(p.id);
                        else s.delete(p.id);
                        setSelected(s);
                      }}
                    />
                  </Td>
                  <Td>
                    {img ? (
                      <img src={fileUrl(img.path)!} alt="" className="size-9 rounded-md object-cover" loading="lazy" />
                    ) : (
                      <div className="grid size-9 place-items-center rounded-md bg-tint/40 text-stone-400">
                        <ImageOff className="size-4" />
                      </div>
                    )}
                  </Td>
                  <Td className="font-medium tabular">{p.code}</Td>
                  <Td>
                    <div className="font-medium">{nameOf(p, locale)}</div>
                    {p.hasVariants && <div className="text-xs text-stone-500">{t('catalog.variants')}: {p.variants.length}</div>}
                  </Td>
                  <Td className="whitespace-nowrap text-xs tabular text-stone-600" dir="ltr">
                    {originals[0] ?? '—'}
                    {originals.length > 1 && <span className="text-stone-400"> +{originals.length - 1}</span>}
                  </Td>
                  <Td className="text-stone-600">{nameOf(p.brand, locale) || '—'}</Td>
                  <Td className="text-stone-600">{[nameOf(p.category, locale), nameOf(p.subcategory, locale)].filter(Boolean).join(' › ') || '—'}</Td>
                  {showCost && (
                    <Td className="whitespace-nowrap tabular text-stone-600">
                      {costs.length === 0 ? '—' : costs.length === 1 ? formatMoney(costs[0], locale) : `${formatMoney(costs[0], locale)} +`}
                    </Td>
                  )}
                  <Td className="whitespace-nowrap tabular">
                    {prices.length === 1 ? formatMoney(prices[0], locale) : `${formatMoney(prices.sort((a, b) => Number(a) - Number(b))[0], locale)} +`}
                  </Td>
                  <Td>
                    <StockBadge state={p.stockState} available={p.available} />
                  </Td>
                  <Td className="tabular text-stone-600">{p.minStock ? new Intl.NumberFormat(locale === 'ar' ? 'ar-EG' : 'en-GB').format(p.minStock) : '—'}</Td>
                  <Td className="whitespace-nowrap text-xs">
                    {p.expiryState ? (
                      <Badge tone={p.expiryState === 'EXPIRED' ? 'danger' : p.expiryState === 'SOON' ? 'warning' : 'muted'}>{formatDate(p.nearestExpiry, locale)}</Badge>
                    ) : (
                      '—'
                    )}
                  </Td>
                  <Td>
                    <div className="flex flex-wrap gap-1">
                      <Badge tone={p.status === 'ACTIVE' ? 'success' : 'muted'}>
                        {t(p.status === 'ACTIVE' ? 'catalog.statusActive' : p.status === 'INACTIVE' ? 'catalog.statusInactive' : 'catalog.statusArchived')}
                      </Badge>
                      {p.publishOnWebsite && <Badge tone="default">{t('catalog.published')}</Badge>}
                    </div>
                  </Td>
                </Tr>
              );
            })}
          </tbody>
        </Table>
        {list.isPending && <p className="p-6 text-center text-sm text-stone-500">{t('common.loading')}</p>}
        {list.data?.items.length === 0 && <p className="p-6 text-center text-sm text-stone-500">{t('common.none')}</p>}
        <div className="flex items-center justify-between border-t border-stone-200 p-3 text-sm">
          <span className="text-stone-500">{t('common.page', { page, pages })}</span>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setFilter('page', String(page - 1))}>
              {t('common.previous')}
            </Button>
            <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => setFilter('page', String(page + 1))}>
              {t('common.next')}
            </Button>
          </div>
        </div>
      </Card>

      {bulkOpen && <BulkDialog ids={[...selected]} onClose={() => setBulkOpen(false)} onDone={() => setSelected(new Set())} />}
      {importOpen && <ImportDialog onClose={() => setImportOpen(false)} />}
    </div>
  );
}

function BulkDialog({ ids, onClose, onDone }: { ids: string[]; onClose: () => void; onDone: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const { can } = useAuth();
  const categories = useCategories();
  const brands = useBrands();
  const [form, setForm] = useState({ categoryId: '', brandId: '', status: '', publish: '', mode: '', value: '', reason: '' });

  const save = useMutation({
    mutationFn: () =>
      api.post<{ updated: number }>('/products/bulk-update', {
        productIds: ids,
        set: {
          ...(form.categoryId ? { categoryId: form.categoryId, subcategoryId: null } : {}),
          ...(form.brandId ? { brandId: form.brandId } : {}),
          ...(form.status ? { status: form.status } : {}),
          ...(form.publish ? { publishOnWebsite: form.publish === 'true' } : {}),
        },
        ...(form.mode && form.value ? { price: { mode: form.mode, value: form.value } } : {}),
        reason: form.reason || undefined,
      }),
    onSuccess: (r) => {
      toast.success(`${t('common.saved')} (${r.updated})`);
      void qc.invalidateQueries({ queryKey: ['products'] });
      onDone();
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t('catalog.bulkEdit')} — {t('catalog.selected', { count: ids.length })}
          </DialogTitle>
        </DialogHeader>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label={t('catalog.category')}>
            <Select value={form.categoryId} onChange={(e) => setForm({ ...form, categoryId: e.target.value })}>
              <option value="">{t('catalog.noChange')}</option>
              {categories.data?.map((c) => (
                <option key={c.id} value={c.id}>
                  {nameOf(c, locale)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t('catalog.brand')}>
            <Select value={form.brandId} onChange={(e) => setForm({ ...form, brandId: e.target.value })}>
              <option value="">{t('catalog.noChange')}</option>
              {brands.data?.map((b) => (
                <option key={b.id} value={b.id}>
                  {nameOf(b, locale)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t('catalog.status')}>
            <Select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}>
              <option value="">{t('catalog.noChange')}</option>
              <option value="ACTIVE">{t('catalog.statusActive')}</option>
              <option value="INACTIVE">{t('catalog.statusInactive')}</option>
            </Select>
          </Field>
          <Field label={t('catalog.published')}>
            <Select value={form.publish} onChange={(e) => setForm({ ...form, publish: e.target.value })}>
              <option value="">{t('catalog.noChange')}</option>
              <option value="true">{t('common.yes')}</option>
              <option value="false">{t('common.no')}</option>
            </Select>
          </Field>
          {can('products.change_price') && (
            <>
              <Field label={t('catalog.bulkPrice')}>
                <Select value={form.mode} onChange={(e) => setForm({ ...form, mode: e.target.value })}>
                  <option value="">{t('catalog.noChange')}</option>
                  <option value="SET">{t('catalog.modeSet')}</option>
                  <option value="INCREASE_PERCENT">{t('catalog.modeIncPct')}</option>
                  <option value="DECREASE_PERCENT">{t('catalog.modeDecPct')}</option>
                  <option value="INCREASE_AMOUNT">{t('catalog.modeIncAmt')}</option>
                  <option value="DECREASE_AMOUNT">{t('catalog.modeDecAmt')}</option>
                </Select>
              </Field>
              <Field label={t('catalog.value')}>
                <Input dir="ltr" inputMode="decimal" value={form.value} disabled={!form.mode} onChange={(e) => setForm({ ...form, value: e.target.value })} />
              </Field>
            </>
          )}
          <div className="sm:col-span-2">
            <Field label={t('catalog.reason')}>
              <Input value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
            </Field>
          </div>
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
