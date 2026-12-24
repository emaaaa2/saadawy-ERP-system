import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ChevronDown, ScanBarcode } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, ApiError } from '@/api';
import { Input } from '@/components/ui/primitives';
import { formatMoney } from '@/lib/format';
import type { Locale } from '@/i18n';
import { nameOf, variantLabel, type Page, type Product, type Variant } from './types';

export interface Picked {
  product: Product;
  variant: Variant;
}

/**
 * One field for scanner and keyboard (R08/R09): a scanned barcode (Enter) selects the exact variant immediately;
 * typing shows matching products by name or code to choose from.
 *
 * mode "code": barcode or item number only, no list (the till's scan field: Enter adds the item at once).
 * mode "name": a dropdown of items, as in the shop's old system: clicking the field opens the whole list (by item
 *   number, more as you scroll), typing narrows it by name; arrows move, Enter takes the highlighted item.
 */
const DROPDOWN_PAGE = 50;
export function ProductPicker({
  onPick,
  autoFocus,
  placeholder,
  inputId,
  large,
  mode = 'all',
}: {
  onPick: (p: Picked) => void;
  autoFocus?: boolean;
  placeholder?: string;
  inputId?: string;
  large?: boolean;
  mode?: 'all' | 'code' | 'name';
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const h = setTimeout(() => setDebounced(q.trim()), 250);
    return () => clearTimeout(h);
  }, [q]);

  const results = useQuery({
    queryKey: ['product-search', debounced],
    queryFn: ({ signal }) => api.get<Page<Product>>(`/products?q=${encodeURIComponent(debounced)}&pageSize=8&status=ACTIVE`, signal),
    enabled: mode === 'all' && debounced.length >= 2,
  });
  // The dropdown (name mode): every active item, paged as the list scrolls; narrowed by what is typed.
  const dropdown = useInfiniteQuery({
    queryKey: ['product-dropdown', debounced],
    queryFn: ({ signal, pageParam }) =>
      api.get<Page<Product>>(`/products?${debounced ? `q=${encodeURIComponent(debounced)}&` : ''}sort=code&pageSize=${DROPDOWN_PAGE}&page=${pageParam}&status=ACTIVE`, signal),
    initialPageParam: 1,
    getNextPageParam: (last) => (last.page * last.pageSize < last.total ? last.page + 1 : undefined),
    enabled: mode === 'name' && open,
  });
  const products = mode === 'name' ? (dropdown.data?.pages.flatMap((pg) => pg.items) ?? []) : (results.data?.items ?? []);
  const options = products.flatMap((p) => p.variants.filter((v) => v.status === 'ACTIVE').map((v) => ({ product: p, variant: v })));
  const listRef = useRef<HTMLDivElement>(null);
  // Keep the highlighted row in view when moving with the arrows.
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  useEffect(() => setActive(0), [debounced]);

  const pick = (p: Picked) => {
    onPick(p);
    setQ('');
    setDebounced('');
    setOpen(false);
    setError(null);
    inputRef.current?.focus();
  };

  // Enter pressed while the list still shows results for older text (typed fast, before the search caught up):
  // search for what is in the box now and take its first item once it arrives.
  const [pendingEnter, setPendingEnter] = useState(false);
  const listReady = dropdown.isSuccess && !dropdown.isFetching;
  useEffect(() => {
    if (!pendingEnter || !listReady || debounced !== q.trim()) return;
    setPendingEnter(false);
    if (options[0]) pick(options[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when the awaited results arrive
  }, [pendingEnter, listReady, debounced]);

  const onEnter = async () => {
    const value = q.trim();
    if (mode === 'name') {
      if (debounced === value && open && listReady) {
        const chosen = options[active];
        if (chosen) pick(chosen);
      } else if (value) {
        setOpen(true);
        setDebounced(value);
        setPendingEnter(true);
      }
      return;
    }
    if (!value) return;
    // Take the code and empty the field at once: a fast scanner may already be typing the next code, and a lookup
    // that answers later must never wipe it (or cut it in half).
    const list = debounced === value ? (results.data?.items ?? []) : [];
    setQ('');
    setDebounced('');
    setOpen(false);
    setError(null);
    try {
      const r = await api.get<{ product: Product; variant: Variant }>(`/products/lookup?barcode=${encodeURIComponent(value)}`);
      onPick(r);
    } catch (e) {
      if (mode === 'code') {
        // An item number that is not also a barcode: find the product with exactly that code.
        if (/^\d{1,9}$/.test(value) && e instanceof ApiError && e.status === 404) {
          try {
            const r = await api.get<Page<Product>>(`/products?q=${value}&pageSize=5&status=ACTIVE`);
            const p = r.items.find((x) => x.code === Number(value));
            const vs = p?.variants.filter((v) => v.status === 'ACTIVE') ?? [];
            if (p && vs.length === 1) {
              onPick({ product: p, variant: vs[0]! });
              inputRef.current?.focus();
              return;
            }
          } catch {
            /* fall through to the message */
          }
        }
        setError(e instanceof ApiError && e.status === 404 ? t('catalog.notFound', { q: value }) : t('common.error'));
        inputRef.current?.focus();
        return;
      }
      const single = list.length === 1 && list[0]!.variants.filter((v) => v.status === 'ACTIVE');
      if (single && single.length === 1) onPick({ product: list[0]!, variant: single[0]! });
      else {
        // Not a barcode: give the text back for a name search (unless something new was typed meanwhile).
        if (!inputRef.current?.value) {
          setQ(value);
          setDebounced(value);
          setOpen(true);
        }
        setError(e instanceof ApiError && e.status === 404 ? t('catalog.notFound', { q: value }) : t('common.error'));
      }
    }
    inputRef.current?.focus();
  };

  return (
    <div className="relative">
      <div className="relative">
        <ScanBarcode className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-stone-400" />
        <Input
          ref={inputRef}
          id={inputId}
          autoFocus={autoFocus}
          className={`${large ? 'h-12 ps-10 text-lg' : 'ps-9'} ${mode === 'name' ? 'pe-9' : ''}`}
          role={mode === 'name' ? 'combobox' : undefined}
          aria-expanded={mode === 'name' ? open : undefined}
          onClick={() => mode === 'name' && setOpen(true)}
          onFocus={() => mode === 'name' && setOpen(true)}
          placeholder={placeholder ?? t('catalog.scanOrSearch')}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setOpen(true);
            setError(null);
            setPendingEnter(false);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void onEnter();
            }
            if (e.key === 'Escape') setOpen(false);
            if (mode === 'name' && e.key === 'ArrowDown' && !open) {
              e.preventDefault();
              setOpen(true);
              return;
            }
            if (mode !== 'code' && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && options.length) {
              e.preventDefault();
              setOpen(true);
              setActive((a) => (e.key === 'ArrowDown' ? (a + 1) % options.length : (a - 1 + options.length) % options.length));
            }
          }}
          onBlur={() => setTimeout(() => setOpen(false), 150)}
        />
        {mode === 'name' && (
          <button
            type="button"
            tabIndex={-1}
            aria-label={t('catalog.showList')}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setOpen((o) => !o);
              inputRef.current?.focus();
            }}
            className="absolute end-2 top-1/2 -translate-y-1/2 rounded p-1 text-stone-500 hover:bg-tint/50"
          >
            <ChevronDown className={`size-4 transition-transform ${open ? 'rotate-180' : ''}`} />
          </button>
        )}
      </div>
      {error && <p className="mt-1 text-xs text-red-700">{error}</p>}
      {mode === 'name' && open && dropdown.isSuccess && options.length === 0 && (
        <div className="absolute z-30 mt-1 w-full rounded-lg border border-stone-200 bg-surface p-3 text-center text-sm text-stone-500 shadow-lg">{t('common.none')}</div>
      )}
      {mode !== 'code' && open && (mode === 'name' || debounced.length >= 2) && options.length > 0 && (
        <div
          ref={listRef}
          role="listbox"
          className="absolute z-30 mt-1 max-h-96 w-full overflow-y-auto rounded-lg border border-stone-200 bg-surface p-1 shadow-lg"
          onScroll={(e) => {
            const el = e.currentTarget;
            if (mode === 'name' && dropdown.hasNextPage && !dropdown.isFetchingNextPage && el.scrollTop + el.clientHeight > el.scrollHeight - 200) void dropdown.fetchNextPage();
          }}
        >
          {options.map(({ product: p, variant: v }, i) => (
                <button
                  key={v.id}
                  data-i={i}
                  role="option"
                  aria-selected={i === active}
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => pick({ product: p, variant: v })}
                  className={`flex w-full items-center justify-between gap-3 rounded-md px-3 py-2 text-start text-sm hover:bg-tint/40 ${mode === 'name' && i === active ? 'bg-tint/60' : ''}`}
                >
                  <span className="min-w-0">
                    <span className="me-2 text-xs text-stone-500 tabular">{p.code}</span>
                    <span className="font-medium">{nameOf(p, locale)}</span>
                    {!v.isDefault && <span className="text-stone-500"> — {variantLabel(v, locale)}</span>}
                  </span>
                  <span className="shrink-0 text-xs text-stone-500 tabular">
                    {formatMoney(v.salePrice, locale)} · {t('catalog.available')}: {v.available}
                  </span>
                </button>
          ))}
          {mode === 'name' && dropdown.isFetchingNextPage && <p className="p-2 text-center text-xs text-stone-500">{t('common.loading')}</p>}
        </div>
      )}
    </div>
  );
}
