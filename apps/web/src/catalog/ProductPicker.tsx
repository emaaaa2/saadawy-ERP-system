import { useQuery } from '@tanstack/react-query';
import { ScanBarcode } from 'lucide-react';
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
 * mode "name": name search only, with a list; arrows move, Enter takes the highlighted item.
 */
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
    enabled: mode !== 'code' && debounced.length >= 2,
  });
  const options = (results.data?.items ?? []).flatMap((p) => p.variants.filter((v) => v.status === 'ACTIVE').map((v) => ({ product: p, variant: v })));
  useEffect(() => setActive(0), [debounced]);

  const pick = (p: Picked) => {
    onPick(p);
    setQ('');
    setDebounced('');
    setOpen(false);
    setError(null);
    inputRef.current?.focus();
  };

  const onEnter = async () => {
    const value = q.trim();
    if (!value) return;
    if (mode === 'name') {
      const chosen = debounced === value ? options[active] : undefined;
      if (chosen) pick(chosen);
      return;
    }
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
          className={large ? "h-12 ps-10 text-lg" : "ps-9"}
          placeholder={placeholder ?? t('catalog.scanOrSearch')}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setOpen(true);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void onEnter();
            }
            if (e.key === 'Escape') setOpen(false);
            if (mode !== 'code' && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && options.length) {
              e.preventDefault();
              setOpen(true);
              setActive((a) => (e.key === 'ArrowDown' ? (a + 1) % options.length : (a - 1 + options.length) % options.length));
            }
          }}
          onBlur={() => setTimeout(() => setOpen(false), 150)}
        />
      </div>
      {error && <p className="mt-1 text-xs text-red-700">{error}</p>}
      {mode !== 'code' && open && debounced.length >= 2 && options.length > 0 && (
        <div className="absolute z-30 mt-1 max-h-80 w-full overflow-y-auto rounded-lg border border-stone-200 bg-surface p-1 shadow-lg">
          {options.map(({ product: p, variant: v }, i) => (
                <button
                  key={v.id}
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
        </div>
      )}
    </div>
  );
}
