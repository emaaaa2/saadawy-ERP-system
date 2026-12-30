import { ArrowDown, ArrowUp, Lock, Printer } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { printWhenReady } from '@/components/PrintArea';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/primitives';
import { ReceiptPrintArea, ReceiptView } from '@/pos/Receipt';
import { useReceiptSettings, type Invoice, type ReceiptFields, type ReceiptSettings } from '@/pos/types';

const GROUPS = ['blocks', 'header', 'details', 'columns', 'summary'] as const;
export type LockedParts = Record<keyof ReceiptFields, string[]>;

/** Every part of the receipt: a tick to print it and arrows to move it. */
export function ReceiptLayoutEditor({ value, locked, onChange }: { value: ReceiptFields; locked: LockedParts; onChange: (v: ReceiptFields) => void }) {
  const { t } = useTranslation();
  const move = (group: keyof ReceiptFields, from: number, to: number) => {
    const list = [...value[group]];
    list.splice(to, 0, ...list.splice(from, 1));
    onChange({ ...value, [group]: list });
  };
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      {GROUPS.map((g) => (
        <fieldset key={g} className="min-w-0 content-start rounded-lg border border-stone-200 p-3">
          <legend className="px-1 text-sm font-semibold">{t(`settings.receiptGroups.${g}`)}</legend>
          <ul className="grid gap-0.5">
            {value[g].map((p, i) => {
              const name = t(`settings.receiptParts.${g}.${p.key}` as 'settings.receiptParts.blocks.header');
              const fixed = locked[g].includes(p.key);
              return (
                <li key={p.key} className="flex items-center gap-1 text-sm">
                  <label className="flex min-w-0 flex-1 items-center gap-2 py-1">
                    <Checkbox checked={p.show} disabled={fixed} onChange={(e) => onChange({ ...value, [g]: value[g].map((x) => (x === p ? { ...x, show: e.target.checked } : x)) })} />
                    <span className={p.show ? '' : 'text-stone-500'}>{name}</span>
                    {fixed && <Lock className="size-3 shrink-0 text-stone-500" aria-label={t('settings.always')} />}
                  </label>
                  <Button type="button" variant="ghost" size="icon" className="size-7" disabled={i === 0} aria-label={t('settings.moveUp', { name })} onClick={() => move(g, i, i - 1)}>
                    <ArrowUp />
                  </Button>
                  <Button type="button" variant="ghost" size="icon" className="size-7" disabled={i === value[g].length - 1} aria-label={t('settings.moveDown', { name })} onClick={() => move(g, i, i + 1)}>
                    <ArrowDown />
                  </Button>
                </li>
              );
            })}
          </ul>
        </fieldset>
      ))}
    </div>
  );
}

/** A made-up invoice (never saved) printed with the settings being edited. */
export function ReceiptPreview({ settings, branch }: { settings: ReceiptSettings; branch: { code: string; nameAr: string; nameEn: string | null; address: string | null; phone: string | null } }) {
  const { t } = useTranslation();
  const qrUrl = useReceiptSettings().data?.qrUrl;
  const item = (id: string, code: number, name: string, quantity: number, unitPrice: string, lineDiscount: string, netTotal: string): Invoice['items'][number] => ({
    id,
    lineNo: code,
    variantId: id,
    quantity,
    returnedQty: 0,
    unitPrice,
    lineDiscount,
    allocatedInvoiceDiscount: '0',
    netTotal,
    nameSnapshot: name,
    refundedAmount: '0',
    variant: { id, barcodes: [], product: { id, code } },
  });
  const invoice: Invoice = {
    id: 'sample',
    number: t('settings.sampleNumber'),
    status: 'POSTED',
    postedAt: '2026-12-30T16:30:00Z',
    customerName: t('settings.sampleCustomer'),
    customerPhone: '201000000000',
    customer: null,
    subtotal: '900',
    lineDiscountTotal: '40',
    invoiceDiscountTotal: '0',
    grandTotal: '860',
    paidTotal: '900',
    changeDue: '40',
    creditTotal: '0',
    voucherApplied: '0',
    voucher: null,
    returnedTotal: '0',
    printCount: 0,
    notes: t('settings.sampleNotes'),
    createdByName: t('settings.sampleCashier'),
    salespersonName: t('settings.sampleSalesperson'),
    discountApprovedByName: null,
    cancelReason: null,
    device: { code: 'C1', name: 'C1' },
    shift: null,
    branch,
    items: [item('a', 1001, t('settings.sampleItem1'), 2, '350', '40', '660'), item('b', 2127, t('settings.sampleItem2'), 1, '200', '0', '200')],
    channel: 'POS',
    editCount: 0,
    edits: [],
    salespersonId: null,
    invoiceDiscountType: null,
    invoiceDiscountValue: null,
    payments: [
      { id: 'p1', amount: '360', reference: null, method: { id: 'cash', kind: 'CASH', nameAr: 'نقدي', nameEn: 'Cash' } },
      { id: 'p2', amount: '500', reference: null, method: { id: 'insta', kind: 'INSTAPAY', nameAr: 'إنستاباي', nameEn: 'InstaPay' } },
    ],
    returns: [],
  };
  const s = { ...settings, qrUrl };
  return (
    <div className="grid min-w-0 content-start gap-2">
      <div className="flex items-center justify-between gap-2">
        <p className="font-semibold">{t('settings.preview')}</p>
        <Button type="button" variant="outline" size="sm" onClick={() => void printWhenReady()}>
          <Printer />
          {t('settings.testPrint')}
        </Button>
      </div>
      <p className="text-xs text-stone-500">{t('settings.previewHint')}</p>
      <div className="max-w-full overflow-x-auto rounded-lg border border-stone-200 bg-tint/30 p-2">
        <div className="mx-auto w-fit shadow">
          <ReceiptView invoice={invoice} settings={s} />
        </div>
      </div>
      <ReceiptPrintArea invoice={invoice} settings={s} />
    </div>
  );
}
