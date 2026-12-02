import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Plus, ScanBarcode } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import { api, ApiError } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import { useBrands, useCategories } from '@/catalog/hooks';
import { nameOf } from '@/catalog/types';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { ConfirmDialog, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, Checkbox, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { formatDateTime, type Locale } from '@/i18n';
import { formatMoney } from '@/lib/format';
import { cn } from '@/lib/utils';

type Status = 'OPEN' | 'COUNTING' | 'REVIEW' | 'APPROVED' | 'CANCELLED';
interface StocktakeRow {
  id: string;
  number: string;
  scope: 'FULL' | 'PARTIAL' | 'CATEGORY' | 'BRAND';
  status: Status;
  createdAt: string;
  approvedAt: string | null;
  _count: { lines: number };
}
interface Line {
  id: string;
  systemQty: number;
  countedQty: number | null;
  difference: number | null;
  countedAt: string | null;
  note: string | null;
  variant: {
    id: string;
    nameAr: string | null;
    product: { id: string; code: number; nameAr: string; brand: { nameAr: string } | null };
    barcodes: { value: string }[];
  };
}
interface Detail extends Omit<StocktakeRow, '_count'> {
  lines: Line[];
  stats: { lines: number; counted: number; surplusQty: number; shortageQty: number; surplusValue: string; shortageValue: string };
}

const statusTone: Record<Status, 'default' | 'success' | 'warning' | 'danger' | 'muted'> = {
  OPEN: 'default',
  COUNTING: 'warning',
  REVIEW: 'default',
  APPROVED: 'success',
  CANCELLED: 'muted',
};

export function StocktakesPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const list = useQuery({ queryKey: ['stocktakes'], queryFn: ({ signal }) => api.get<StocktakeRow[]>('/stocktakes', signal) });

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader
        title={t('stocktake.title')}
        subtitle={t('stocktake.subtitle')}
        actions={
          <Button onClick={() => setCreating(true)}>
            <Plus />
            {t('stocktake.new')}
          </Button>
        }
      />
      <Card>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th>{t('inventory.number')}</Th>
              <Th>{t('stocktake.scope')}</Th>
              <Th>{t('stocktake.status')}</Th>
              <Th>{t('stocktake.lines')}</Th>
              <Th>{t('catalog.date')}</Th>
            </Tr>
          </thead>
          <tbody>
            {list.data?.map((s) => (
              <Tr key={s.id} className="cursor-pointer" onClick={() => navigate(`/stocktakes/${s.id}`)}>
                <Td dir="ltr" className="text-start font-medium tabular">{s.number}</Td>
                <Td>{t(`stocktake.${s.scope}`)}</Td>
                <Td>
                  <Badge tone={statusTone[s.status]}>{t(`stocktake.${s.status}`)}</Badge>
                </Td>
                <Td className="tabular">{s._count.lines}</Td>
                <Td className="whitespace-nowrap tabular">{formatDateTime(s.createdAt, locale)}</Td>
              </Tr>
            ))}
          </tbody>
        </Table>
        {list.data?.length === 0 && <p className="p-6 text-center text-sm text-stone-500">{t('common.none')}</p>}
      </Card>
      {creating && <NewStocktakeDialog onClose={() => setCreating(false)} onCreated={(id) => navigate(`/stocktakes/${id}`)} />}
    </div>
  );
}

function NewStocktakeDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const categories = useCategories();
  const brands = useBrands();
  const [scope, setScope] = useState<StocktakeRow['scope']>('PARTIAL');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const create = useMutation({
    mutationFn: () =>
      api.post<{ id: string }>('/stocktakes', {
        scope,
        categoryIds: scope === 'CATEGORY' ? [...picked] : [],
        brandIds: scope === 'BRAND' ? [...picked] : [],
      }),
    onSuccess: (r) => onCreated(r.id),
    onError: (e) => errorToast(e, t('common.error')),
  });
  const options = scope === 'CATEGORY' ? categories.data ?? [] : scope === 'BRAND' ? brands.data ?? [] : [];
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('stocktake.new')}</DialogTitle>
        </DialogHeader>
        <Field label={t('stocktake.scope')}>
          <Select
            value={scope}
            onChange={(e) => {
              setScope(e.target.value as StocktakeRow['scope']);
              setPicked(new Set());
            }}
          >
            {(['PARTIAL', 'FULL', 'CATEGORY', 'BRAND'] as const).map((s) => (
              <option key={s} value={s}>
                {t(`stocktake.${s}`)}
              </option>
            ))}
          </Select>
        </Field>
        {options.length > 0 && (
          <div className="grid max-h-60 gap-1 overflow-y-auto rounded-lg border border-stone-200 p-3 sm:grid-cols-2">
            {options.map((o) => (
              <label key={o.id} className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={picked.has(o.id)}
                  onChange={(e) => {
                    const s = new Set(picked);
                    if (e.target.checked) s.add(o.id);
                    else s.delete(o.id);
                    setPicked(s);
                  }}
                />
                {nameOf(o, locale)}
              </label>
            ))}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button disabled={create.isPending || ((scope === 'CATEGORY' || scope === 'BRAND') && picked.size === 0)} onClick={() => create.mutate()}>
            {t('stocktake.new')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Count screen: the scanner field keeps focus so a cashier can scan continuously (R14). */
export function StocktakeDetailPage() {
  const { id } = useParams();
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const { can } = useAuth();
  const scanRef = useRef<HTMLInputElement>(null);
  const [scan, setScan] = useState('');
  const [last, setLast] = useState<{ name: string; countedQty: number; ok: boolean; message?: string } | null>(null);
  const [onlyDiffs, setOnlyDiffs] = useState(false);
  const [approving, setApproving] = useState(false);
  const [uncountedAsZero, setUncountedAsZero] = useState(false);
  const [editing, setEditing] = useState<Line | null>(null);

  const detail = useQuery({ queryKey: ['stocktake', id], queryFn: ({ signal }) => api.get<Detail>(`/stocktakes/${id}`, signal) });
  const refresh = () => qc.invalidateQueries({ queryKey: ['stocktake', id] });

  const count = useMutation({
    mutationFn: (body: object) => api.post<{ name: string; countedQty: number }>(`/stocktakes/${id}/counts`, body),
    onSuccess: (r) => {
      setLast({ name: r.name, countedQty: r.countedQty, ok: true });
      void refresh();
    },
    onError: (e) => {
      setLast({ name: scan, countedQty: 0, ok: false, message: e instanceof ApiError ? e.message : t('common.error') });
      // Audible cue for a failed scan, so the counter notices without looking at the screen.
      try {
        const ctx = new AudioContext();
        const o = ctx.createOscillator();
        o.frequency.value = 220;
        o.connect(ctx.destination);
        o.start();
        o.stop(ctx.currentTime + 0.25);
      } catch {
        /* no audio */
      }
    },
    onSettled: () => scanRef.current?.focus(),
  });
  const transition = useMutation({
    mutationFn: (action: 'submit' | 'reopen' | 'cancel' | 'approve') =>
      api.post<{ gain?: string; loss?: string }>(`/stocktakes/${id}/${action}`, action === 'approve' ? { uncountedAsZero } : {}),
    onSuccess: (r, action) => {
      if (action === 'approve') toast.success(t('stocktake.approved', { gain: formatMoney(r.gain, locale), loss: formatMoney(r.loss, locale) }));
      else toast.success(t('common.saved'));
      setApproving(false);
      void refresh();
      void qc.invalidateQueries({ queryKey: ['stocktakes'] });
      void qc.invalidateQueries({ queryKey: ['products'] });
      void qc.invalidateQueries({ queryKey: ['inventory'] });
    },
    onError: (e) => errorToast(e, t('common.error')),
  });

  if (!detail.data) return <p className="p-6 text-sm text-stone-500">{t('common.loading')}</p>;
  const st = detail.data;
  const counting = st.status === 'COUNTING';
  const lines = onlyDiffs ? st.lines.filter((l) => l.difference !== null && l.difference !== 0) : st.lines;

  return (
    <div className="mx-auto grid max-w-6xl gap-4">
      <PageHeader
        title={`${t('stocktake.title')} ${st.number}`}
        subtitle={`${t(`stocktake.${st.scope}`)} · ${t(`stocktake.${st.status}`)}`}
        actions={
          <div className="flex flex-wrap gap-2">
            {counting && (
              <Button variant="secondary" onClick={() => transition.mutate('submit')}>
                {t('stocktake.submit')}
              </Button>
            )}
            {st.status === 'REVIEW' && (
              <Button variant="outline" onClick={() => transition.mutate('reopen')}>
                {t('stocktake.reopen')}
              </Button>
            )}
            {st.status === 'REVIEW' && can('stocktake.approve') && (
              <Button onClick={() => setApproving(true)}>
                <CheckCircle2 />
                {t('stocktake.approve')}
              </Button>
            )}
            {['COUNTING', 'REVIEW'].includes(st.status) && can('stocktake.approve') && (
              <Button variant="ghost" className="text-red-700" onClick={() => transition.mutate('cancel')}>
                {t('stocktake.cancel')}
              </Button>
            )}
          </div>
        }
      />

      <div className="grid gap-3 md:grid-cols-4">
        {[
          [t('stocktake.counted'), `${st.stats.counted} / ${st.stats.lines}`],
          [t('stocktake.shortage'), `${st.stats.shortageQty} · ${formatMoney(st.stats.shortageValue, locale)}`],
          [t('stocktake.surplus'), `${st.stats.surplusQty} · ${formatMoney(st.stats.surplusValue, locale)}`],
          [t('stocktake.status'), t(`stocktake.${st.status}`)],
        ].map(([k, v]) => (
          <Card key={k}>
            <CardContent className="pt-5">
              <p className="text-xs text-stone-500">{k}</p>
              <p className="mt-1 font-semibold tabular">{v}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      {counting && (
        <Card>
          <CardContent className="grid gap-3 pt-5 md:grid-cols-[1fr_1fr]">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (scan.trim()) count.mutate({ barcode: scan.trim(), mode: 'ADD', quantity: 1 });
                setScan('');
              }}
            >
              <div className="relative">
                <ScanBarcode className="pointer-events-none absolute start-3 top-1/2 size-5 -translate-y-1/2 text-gold" />
                <Input ref={scanRef} autoFocus dir="ltr" className="h-12 ps-11 text-lg" placeholder={t('stocktake.scanHere')} value={scan} onChange={(e) => setScan(e.target.value)} />
              </div>
            </form>
            {last && (
              <div className={cn('flex items-center rounded-lg px-4 text-sm', last.ok ? 'bg-sage/15' : 'bg-red-50 text-red-800 dark:bg-red-950 dark:text-red-300')}>
                {last.ok ? (
                  <span>
                    {t('stocktake.lastScan')}: <b>{last.name}</b> → <b className="tabular">{last.countedQty}</b>
                  </span>
                ) : (
                  <span>{last.message}</span>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      <Card>
        <div className="flex items-center justify-end border-b border-stone-200 p-3">
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={onlyDiffs} onChange={(e) => setOnlyDiffs(e.target.checked)} />
            {t('stocktake.onlyDiffs')}
          </label>
        </div>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th>{t('catalog.code')}</Th>
              <Th>{t('catalog.name')}</Th>
              <Th>{t('stocktake.systemQty')}</Th>
              <Th>{t('stocktake.countedQty')}</Th>
              <Th>{t('stocktake.difference')}</Th>
              <Th />
            </Tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <Tr key={l.id}>
                <Td className="tabular">{l.variant.product.code}</Td>
                <Td>
                  {l.variant.product.nameAr}
                  {l.variant.nameAr && <span className="text-stone-500"> — {l.variant.nameAr}</span>}
                </Td>
                <Td className="tabular">{l.systemQty}</Td>
                <Td className="font-semibold tabular">{l.countedQty ?? <span className="font-normal text-stone-400">{t('stocktake.notCounted')}</span>}</Td>
                <Td dir="ltr" className={cn('text-start font-semibold tabular', (l.difference ?? 0) < 0 ? 'text-red-700' : (l.difference ?? 0) > 0 ? 'text-sage' : '')}>
                  {l.difference === null ? '—' : l.difference > 0 ? `+${l.difference}` : l.difference}
                </Td>
                <Td>
                  {counting && (
                    <Button size="sm" variant="ghost" onClick={() => setEditing(l)}>
                      {t('stocktake.setQty')}
                    </Button>
                  )}
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </Card>

      {editing && (
        <SetQtyDialog
          line={editing}
          onClose={() => {
            setEditing(null);
            scanRef.current?.focus();
          }}
          onSave={(q) => count.mutate({ variantId: editing.variant.id, mode: 'SET', quantity: q })}
        />
      )}
      <ConfirmDialog
        open={approving}
        onOpenChange={setApproving}
        title={t('stocktake.approve')}
        description={t('stocktake.approveConfirm')}
        confirmLabel={t('stocktake.approve')}
        cancelLabel={t('common.cancel')}
        pending={transition.isPending}
        onConfirm={() => transition.mutate('approve')}
      >
        {st.scope !== 'PARTIAL' && (
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={uncountedAsZero} onChange={(e) => setUncountedAsZero(e.target.checked)} />
            {t('stocktake.uncountedAsZero')}
          </label>
        )}
      </ConfirmDialog>
    </div>
  );
}

function SetQtyDialog({ line, onClose, onSave }: { line: Line; onClose: () => void; onSave: (q: number) => void }) {
  const { t } = useTranslation();
  const [q, setQ] = useState(String(line.countedQty ?? ''));
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>
            {t('stocktake.setQty')} — {line.variant.product.nameAr}
          </DialogTitle>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            onSave(Number(q));
            onClose();
          }}
          className="grid gap-3"
        >
          <Field label={t('stocktake.countedQty')}>
            <Input type="number" min={0} dir="ltr" autoFocus value={q} onChange={(e) => setQ(e.target.value)} required />
          </Field>
          <DialogFooter>
            <Button type="submit">{t('common.save')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
