import { printWhenReady } from '@/components/PrintArea';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import JsBarcode from 'jsbarcode';
import { Eye, Printer, Settings2, Trash2 } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Card, CardContent, Checkbox, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import type { Locale } from '@/i18n';
import { formatMoney } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useLabelSettings, useProduct } from './hooks';
import { ProductPicker, type Picked } from './ProductPicker';
import { nameOf, variantLabel, type LabelSettings } from './types';

type StickerType = 'FULL' | 'SPLIT';
interface QueueItem extends Picked {
  key: string;
  copies: number;
  type: StickerType;
}

/** Real Code 128 (R09) rendered as SVG and scaled uniformly, so it stays readable by any scanner. */
function Code128({ value, height }: { value: string; height: string }) {
  const ref = useRef<SVGSVGElement>(null);
  useLayoutEffect(() => {
    if (!ref.current) return;
    JsBarcode(ref.current, value, { format: 'CODE128', displayValue: false, margin: 0, height: 60, width: 2, background: 'transparent' });
    const w = ref.current.getAttribute('width');
    const h = ref.current.getAttribute('height');
    if (w && h) {
      ref.current.setAttribute('viewBox', `0 0 ${parseFloat(w)} ${parseFloat(h)}`);
      ref.current.setAttribute('preserveAspectRatio', 'none');
      ref.current.removeAttribute('width');
      ref.current.removeAttribute('height');
    }
  }, [value]);
  return <svg ref={ref} style={{ width: '100%', height, display: 'block' }} />;
}

export function Sticker({ item, s, locale }: { item: QueueItem; s: LabelSettings; locale: Locale }) {
  const internal = item.variant.barcodes.find((b) => b.kind === 'INTERNAL')?.value ?? item.variant.barcodes[0]?.value ?? String(item.product.code);
  const w = s.orientation === 'landscape' ? Math.max(s.widthMm, s.heightMm) : Math.min(s.widthMm, s.heightMm);
  const h = s.orientation === 'landscape' ? Math.min(s.widthMm, s.heightMm) : Math.max(s.widthMm, s.heightMm);
  const name = nameOf(item.product, locale);
  const vl = variantLabel(item.variant, locale);
  const textStyle = { fontSize: `${s.fontSizePt}pt`, lineHeight: 1.15 };
  const top = (
    <>
      {s.showLogo && <img src="/brand/logo-trimmed.svg" alt="" style={{ height: `${s.fontSizePt * 0.9}mm`, width: 'auto', filter: 'grayscale(1) contrast(2)' }} />}
      {s.showBrandName && <div style={{ ...textStyle, fontWeight: 700, letterSpacing: '0.04em' }}>{s.brandText}</div>}
      {/* Up to two lines, so long names fit narrow stickers (e.g. 2.8 cm) instead of being cut after a few words. */}
      {s.showProductName && <div style={{ ...textStyle, overflow: 'hidden', display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflowWrap: 'anywhere', maxWidth: '100%' }}>{name}</div>}
      {s.showVariant && vl && <div style={{ ...textStyle, overflow: 'hidden', whiteSpace: 'nowrap' }}>{vl}</div>}
    </>
  );
  const fullName = s.showVariant && vl ? `${name} — ${vl}` : name;
  // Long names print a little smaller, so they fit on two lines.
  const nameSize = s.fontSizePt * (fullName.length > 40 ? 0.7 : fullName.length > 26 ? 0.8 : 1);
  const dots = <div style={{ borderTop: '0.35mm dotted #000', width: '92%', flexShrink: 0 }} />;
  // The shop's old sticker: name between two dotted lines, barcode, then a big code (left) and the price (right).
  const full = (
    <div
      style={{
        width: '100%',
        height: '100%',
        boxSizing: 'border-box',
        border: s.showBorder ? '0.2mm solid #000' : undefined,
        padding: '0.6mm 1mm',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '0.6mm',
      }}
    >
      {s.showLogo && <img src="/brand/logo-trimmed.svg" alt="" style={{ height: '4mm', width: 'auto', flexShrink: 0, filter: 'grayscale(1) contrast(2)' }} />}
      {s.showBrandName && <div style={{ ...textStyle, fontSize: `${s.fontSizePt * 0.75}pt`, fontWeight: 700, flexShrink: 0 }}>{s.brandText}</div>}
      {s.showProductName && (
        <>
          {dots}
          <div style={{ fontSize: `${nameSize}pt`, lineHeight: 1.3, fontWeight: 700, flexShrink: 0, overflow: 'hidden', display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflowWrap: 'anywhere', maxWidth: '100%' }}>
            {fullName}
          </div>
          {dots}
        </>
      )}
      {/* The barcode gives way when the text needs room; white space on both sides keeps it scannable. */}
      <div style={{ flex: '1 1 0', minHeight: '4mm', maxHeight: `${s.barcodeHeightMm}mm`, width: '100%', boxSizing: 'border-box', padding: '0 1.5mm' }}>
        <Code128 value={internal} height="100%" />
      </div>
      {(s.showCode || s.showPrice) && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', width: '100%', direction: 'ltr', flexShrink: 0, fontWeight: 700, lineHeight: 1.2, whiteSpace: 'nowrap' }}>
          {s.showCode ? <span style={{ fontSize: `${s.fontSizePt * (internal.length > 8 ? 0.9 : 1.4)}pt` }}>{internal}</span> : <span />}
          {s.showPrice && (
            <span dir={locale === 'ar' ? 'rtl' : 'ltr'} style={{ fontSize: `${s.fontSizePt * 1.1}pt` }}>
              {Number(item.variant.salePrice)} {locale === 'ar' ? 'ج.م' : 'EGP'}
            </span>
          )}
        </div>
      )}
    </div>
  );
  return (
    <div
      className="sticker"
      style={{
        width: `${w}mm`,
        height: `${h}mm`,
        padding: `${s.marginMm}mm`,
        boxSizing: 'border-box',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: item.type === 'SPLIT' ? 'space-between' : 'center',
        gap: item.type === 'SPLIT' ? 0 : '0.6mm',
        background: '#fff',
        color: '#000',
        fontFamily: 'Alexandria Variable, Inter Variable, sans-serif',
        textAlign: 'center',
      }}
    >
      {item.type === 'FULL' ? (
        full
      ) : (
        <>
          {/* Split sticker: top half = identity & price, bottom half = barcode — separated by a fold line. */}
          <div style={{ height: '48%', display: 'flex', flexDirection: 'column', justifyContent: 'center', width: '100%' }}>
            {top}
            {s.showPrice && <div style={{ ...textStyle, fontWeight: 700 }}>{formatMoney(item.variant.salePrice, locale)}</div>}
          </div>
          <div style={{ borderTop: '0.2mm dashed #000', width: '100%' }} />
          <div style={{ height: '48%', display: 'flex', flexDirection: 'column', justifyContent: 'center', width: '100%' }}>
            <Code128 value={internal} height={`${Math.min(s.barcodeHeightMm, h * 0.3)}mm`} />
            {s.showCode && <div style={{ ...textStyle, direction: 'ltr' }}>{internal}</div>}
          </div>
        </>
      )}
    </div>
  );
}

/** Print-only layer: one @page per row of stickers, sized from the label settings (thermal or normal printers). */
function PrintArea({ items, s, locale }: { items: QueueItem[]; s: LabelSettings; locale: Locale }) {
  const labels = items.flatMap((i) => Array.from({ length: i.copies }, (_, n) => ({ ...i, key: `${i.key}-${n}` })));
  const w = s.orientation === 'landscape' ? Math.max(s.widthMm, s.heightMm) : Math.min(s.widthMm, s.heightMm);
  const h = s.orientation === 'landscape' ? Math.min(s.widthMm, s.heightMm) : Math.max(s.widthMm, s.heightMm);
  const pageW = s.columns * w + (s.columns - 1) * s.gapMm;
  const rows: (typeof labels)[] = [];
  for (let i = 0; i < labels.length; i += s.columns) rows.push(labels.slice(i, i + s.columns));
  return createPortal(
    <div id="print-area">
      <style>{`
        @media screen { #print-area { display: none; } }
        @media print {
          @page { size: ${pageW}mm ${h}mm; margin: 0; }
          html, body { margin: 0 !important; padding: 0 !important; background: #fff !important; }
          body > *:not(#print-area) { display: none !important; }
          #print-area .row { display: flex; gap: ${s.gapMm}mm; width: ${pageW}mm; height: ${h}mm; page-break-after: always; break-after: page; }
          #print-area .row:last-child { page-break-after: auto; break-after: auto; }
        }
      `}</style>
      {rows.map((r, i) => (
        <div key={i} className="row">
          {r.map((l) => (
            <Sticker key={l.key} item={l} s={s} locale={locale} />
          ))}
        </div>
      ))}
    </div>,
    document.body,
  );
}

export function BarcodePrintPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const { can } = useAuth();
  const [params] = useSearchParams();
  const settings = useLabelSettings();
  const preset = useProduct(params.get('product') ?? undefined);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [type, setType] = useState<StickerType>('FULL');
  const [copies, setCopies] = useState('1');
  const [pending, setPending] = useState<Picked | null>(null);
  const [preview, setPreview] = useState(false);
  const [editSettings, setEditSettings] = useState(false);
  const copiesRef = useRef<HTMLInputElement>(null);

  // Opened from a product page: pre-fill its variants.
  useEffect(() => {
    if (preset.data && queue.length === 0) {
      setQueue(
        preset.data.variants
          .filter((v) => v.status === 'ACTIVE')
          .map((v) => ({ key: crypto.randomUUID(), product: preset.data!, variant: v, copies: 1, type: 'FULL' as const })),
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preset.data]);

  const add = (p: Picked, n: number) => {
    if (n < 1) return;
    // Same variant + same sticker type → increase copies instead of a duplicate row.
    setQueue((q) => {
      const existing = q.find((i) => i.variant.id === p.variant.id && i.type === type);
      if (existing) return q.map((i) => (i === existing ? { ...i, copies: i.copies + n } : i));
      return [...q, { ...p, key: crypto.randomUUID(), copies: n, type }];
    });
    setPending(null);
    setCopies('1');
  };

  const total = useMemo(() => queue.reduce((a, i) => a + i.copies, 0), [queue]);
  const s = settings.data;

  return (
    <div className="mx-auto grid max-w-6xl gap-4">
      <PageHeader
        title={t('labels.title')}
        subtitle={t('labels.subtitle')}
        actions={
          can('settings.manage') && (
            <Button variant="outline" onClick={() => setEditSettings(true)}>
              <Settings2 />
              {t('labels.settings')}
            </Button>
          )
        }
      />
      <Card>
        <CardContent className="grid gap-3 pt-5 md:grid-cols-[2fr_1fr_120px_auto] md:items-end">
          <Field label={t('catalog.scanOrSearch')}>
            <ProductPicker
              autoFocus
              onPick={(p) => {
                // Scanner flow: a scan with copies already typed adds immediately; otherwise jump to the copies field.
                setPending(p);
                setTimeout(() => copiesRef.current?.select(), 0);
              }}
            />
          </Field>
          <Field label={t('labels.stickerType')}>
            <Select value={type} onChange={(e) => setType(e.target.value as StickerType)}>
              <option value="FULL">{t('labels.full')}</option>
              <option value="SPLIT">{t('labels.split')}</option>
            </Select>
          </Field>
          <Field label={t('labels.copies')}>
            <Input
              ref={copiesRef}
              type="number"
              min={1}
              dir="ltr"
              value={copies}
              onChange={(e) => setCopies(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && pending) {
                  e.preventDefault();
                  add(pending, Number(copies));
                }
              }}
            />
          </Field>
          <Button disabled={!pending || Number(copies) < 1} onClick={() => pending && add(pending, Number(copies))}>
            {t('labels.add')}
          </Button>
          {pending && (
            <p className="text-sm text-stone-600 md:col-span-4">
              {pending.product.code} — {nameOf(pending.product, locale)} {variantLabel(pending.variant, locale) && `— ${variantLabel(pending.variant, locale)}`}
            </p>
          )}
        </CardContent>
      </Card>

      <Card>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 p-3">
          <p className="font-semibold">
            {t('labels.queue')} · <span className="tabular">{t('labels.totalLabels', { count: total })}</span>
          </p>
          <div className="flex gap-2">
            <Button variant="ghost" disabled={!queue.length} onClick={() => setQueue([])}>
              {t('labels.clear')}
            </Button>
            <Button variant="outline" disabled={!queue.length || !s} onClick={() => setPreview(true)}>
              <Eye />
              {t('labels.preview')}
            </Button>
            <Button disabled={!queue.length || !s} onClick={() => void printWhenReady()}>
              <Printer />
              {t('labels.print')}
            </Button>
          </div>
        </div>
        {queue.length === 0 ? (
          <p className="p-6 text-center text-sm text-stone-500">{t('labels.empty')}</p>
        ) : (
          <Table>
            <thead>
              <Tr className="hover:bg-transparent">
                <Th>{t('catalog.code')}</Th>
                <Th>{t('catalog.name')}</Th>
                <Th>{t('catalog.barcodes')}</Th>
                <Th>{t('labels.stickerType')}</Th>
                <Th className="w-28">{t('labels.copies')}</Th>
                <Th />
              </Tr>
            </thead>
            <tbody>
              {queue.map((i) => (
                <Tr key={i.key}>
                  <Td className="tabular">{i.product.code}</Td>
                  <Td>
                    {nameOf(i.product, locale)}
                    {variantLabel(i.variant, locale) && <span className="text-stone-500"> — {variantLabel(i.variant, locale)}</span>}
                  </Td>
                  <Td dir="ltr" className="text-start text-xs tabular">
                    {i.variant.barcodes.find((b) => b.kind === 'INTERNAL')?.value ?? <span className="text-red-700">{t('labels.noInternal')}</span>}
                  </Td>
                  <Td>
                    <Select className="h-8" value={i.type} onChange={(e) => setQueue((q) => q.map((x) => (x === i ? { ...x, type: e.target.value as StickerType } : x)))}>
                      <option value="FULL">{t('labels.full')}</option>
                      <option value="SPLIT">{t('labels.split')}</option>
                    </Select>
                  </Td>
                  <Td>
                    <Input
                      type="number"
                      min={1}
                      dir="ltr"
                      className="h-8"
                      value={i.copies}
                      onChange={(e) => setQueue((q) => q.map((x) => (x === i ? { ...x, copies: Math.max(1, Number(e.target.value) || 1) } : x)))}
                    />
                  </Td>
                  <Td>
                    <Button variant="ghost" size="icon" onClick={() => setQueue((q) => q.filter((x) => x !== i))}>
                      <Trash2 className="text-red-700" />
                    </Button>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {s && <PrintArea items={queue} s={s} locale={locale} />}

      {preview && s && (
        <Dialog open onOpenChange={setPreview}>
          <DialogContent className="max-w-4xl">
            <DialogHeader>
              <DialogTitle>
                {t('labels.preview')} · {t('labels.totalLabels', { count: total })}
              </DialogTitle>
            </DialogHeader>
            <div className="flex max-h-[65vh] flex-wrap gap-3 overflow-y-auto rounded-lg bg-stone-200 p-4">
              {queue.flatMap((i) =>
                Array.from({ length: Math.min(i.copies, 30) }, (_, n) => (
                  <div key={`${i.key}-${n}`} className="shadow ring-1 ring-black/10" style={{ zoom: 2 }}>
                    <Sticker item={i} s={s} locale={locale} />
                  </div>
                )),
              )}
            </div>
            <DialogFooter>
              <Button onClick={() => void printWhenReady()}>
                <Printer />
                {t('labels.print')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      {editSettings && s && <LabelSettingsDialog value={s} onClose={() => setEditSettings(false)} />}
    </div>
  );
}

function LabelSettingsDialog({ value, onClose }: { value: LabelSettings; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [s, setS] = useState(value);
  const num = (k: keyof LabelSettings) => (e: React.ChangeEvent<HTMLInputElement>) => setS({ ...s, [k]: Number(e.target.value) });
  const save = useMutation({
    mutationFn: () => api.put('/settings/printing.barcodeLabel', { value: s }),
    onSuccess: () => {
      toast.success(t('common.saved'));
      void qc.invalidateQueries({ queryKey: ['settings', 'printing.barcodeLabel'] });
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  const bools: [keyof LabelSettings, string][] = [
    ['showLogo', 'labels.showLogo'],
    ['showBrandName', 'labels.showBrand'],
    ['showProductName', 'labels.showName'],
    ['showVariant', 'labels.showVariant'],
    ['showCode', 'labels.showCode'],
    ['showPrice', 'labels.showPrice'],
    ['showBorder', 'labels.showBorder'],
  ];
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t('labels.settings')}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-4 md:grid-cols-[1fr_auto]">
          <div className="grid grid-cols-2 gap-3">
            <Field label={t('labels.width')}>
              <Input type="number" dir="ltr" step="0.5" value={s.widthMm} onChange={num('widthMm')} />
            </Field>
            <Field label={t('labels.height')}>
              <Input type="number" dir="ltr" step="0.5" value={s.heightMm} onChange={num('heightMm')} />
            </Field>
            <Field label={t('labels.orientation')}>
              <Select value={s.orientation} onChange={(e) => setS({ ...s, orientation: e.target.value as LabelSettings['orientation'] })}>
                <option value="landscape">{t('labels.landscape')}</option>
                <option value="portrait">{t('labels.portrait')}</option>
              </Select>
            </Field>
            <Field label={t('labels.margin')}>
              <Input type="number" dir="ltr" step="0.5" value={s.marginMm} onChange={num('marginMm')} />
            </Field>
            <Field label={t('labels.columns')}>
              <Input type="number" dir="ltr" min={1} max={6} value={s.columns} onChange={num('columns')} />
            </Field>
            <Field label={t('labels.gap')}>
              <Input type="number" dir="ltr" step="0.5" value={s.gapMm} onChange={num('gapMm')} />
            </Field>
            <Field label={t('labels.barcodeHeight')}>
              <Input type="number" dir="ltr" step="0.5" value={s.barcodeHeightMm} onChange={num('barcodeHeightMm')} />
            </Field>
            <Field label={t('labels.fontSize')}>
              <Input type="number" dir="ltr" step="0.5" value={s.fontSizePt} onChange={num('fontSizePt')} />
            </Field>
            <Field label={t('labels.brandText')}>
              <Input dir="ltr" value={s.brandText} onChange={(e) => setS({ ...s, brandText: e.target.value })} />
            </Field>
            <div className="col-span-2 flex flex-wrap gap-x-5 gap-y-2">
              {bools.map(([k, label]) => (
                <label key={k} className="flex items-center gap-2 text-sm">
                  <Checkbox checked={s[k] as boolean} onChange={(e) => setS({ ...s, [k]: e.target.checked })} />
                  {t(label as never)}
                </label>
              ))}
            </div>
          </div>
          <div className={cn('grid place-items-center gap-3 rounded-lg bg-stone-200 p-4')}>
            {(['FULL', 'SPLIT'] as const).map((type) => (
              <div key={type} className="shadow ring-1 ring-black/10" style={{ zoom: 1.6 }}>
                <Sticker item={SAMPLE(type)} s={s} locale="ar" />
              </div>
            ))}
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

/** Preview sample for the settings dialog only (never printed or stored). */
const SAMPLE = (type: StickerType): QueueItem => ({
  key: `sample-${type}`,
  type,
  copies: 1,
  product: { code: 1000, nameAr: 'اسم الصنف', nameEn: 'Product name' } as QueueItem['product'],
  variant: {
    id: 'sample',
    isDefault: false,
    nameAr: 'أحمر 05',
    nameEn: 'Red 05',
    attributes: [],
    salePrice: '150.00',
    barcodes: [{ id: 'x', value: '100001', kind: 'INTERNAL' }],
  } as unknown as QueueItem['variant'],
});
