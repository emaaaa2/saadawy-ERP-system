import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { Locale } from '@/i18n';
import { QrCode } from '@/components/QrCode';
import { useCompany, type Invoice, type ReceiptSettings } from './types';

/** Printed width of the receipt on each paper (owner: the shop's roll prints 7.9 cm wide). */
const WIDTH_MM: Record<ReceiptSettings['paper'], number> = { '80': 79, '58': 54, A4: 190 };

/** Numbers as the old system printed them: plain, Latin digits, no trailing zeros (344.5, 20). */
const n = (v: string | number | null | undefined) => {
  const x = Math.round(Number(v ?? 0) * 100) / 100;
  return Number.isFinite(x) ? String(x) : '0';
};

/** 22/12/2026 10:38:48 م — Cairo time, the old receipt's format. */
function stamp(iso: string, locale: Locale) {
  const d = new Date(iso);
  const date = d.toLocaleDateString('en-GB', { timeZone: 'Africa/Cairo' });
  const time = d.toLocaleTimeString('en-US', { timeZone: 'Africa/Cairo', hour12: true, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const [clock, half] = time.split(' ');
  return { digits: `${date} ${clock}`, half: locale === 'ar' ? (half === 'AM' ? 'ص' : 'م') : half };
}

/**
 * Receipt body, in the shop's old layout: logo and address, the invoice number in a big box beside the customer
 * details, a ruled items table (price / discount / after discount / qty / total), the summary, then "amount due",
 * "paid" and "change" boxes. Shown on screen and printed; one continuous strip however long the invoice is.
 */
export function ReceiptView({ invoice, settings, reprint }: { invoice: Invoice; settings: ReceiptSettings & { qrUrl?: string | null }; reprint?: boolean }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const company = useCompany().data;
  const small = settings.paper === '58';
  const fs = small ? '7.5pt' : '8.5pt';
  const discount = Number(invoice.lineDiscountTotal) + Number(invoice.invoiceDiscountTotal);
  const voucher = Number(invoice.voucherApplied ?? 0);
  const credit = Number(invoice.creditTotal);
  const due = Math.max(0, Number(invoice.grandTotal) - credit - voucher);
  const name = company ? (locale === 'en' ? company.nameEn || company.nameAr : company.nameAr) : invoice.branch.nameAr;
  const address = invoice.branch.address || company?.address;
  const phone = invoice.customer?.phone ?? invoice.customerPhone;

  const cell: CSSProperties = { border: '1px solid #000', padding: '0.6mm 0.8mm', textAlign: 'center', verticalAlign: 'middle' };
  const head: CSSProperties = { ...cell, fontWeight: 700, fontSize: '0.92em', lineHeight: 1.1 };
  const box: CSSProperties = { border: '1px dashed #000', padding: '1mm 1.5mm', textAlign: 'center', fontWeight: 700 };
  const label = (k: string, v: React.ReactNode) => (
    <div>
      {k} : <span style={{ fontWeight: 700 }}>{v}</span>
    </div>
  );

  return (
    <div
      dir={i18n.dir()}
      style={{
        width: `${WIDTH_MM[settings.paper]}mm`,
        boxSizing: 'border-box',
        fontSize: fs,
        lineHeight: 1.35,
        color: '#000',
        background: '#fff',
        fontFamily: 'Arial, Tahoma, "Alexandria Variable", sans-serif',
        padding: '2mm 1.5mm',
      }}
    >
      <div style={{ borderInline: '1px solid #000', padding: '0 1.5mm 2mm' }}>
        {/* Header: logo, shop name, address */}
        <div style={{ textAlign: 'center', paddingTop: '1.5mm' }}>
          {settings.showLogo && <img src="/brand/logo-trimmed.svg" alt="" style={{ height: small ? '9mm' : '11mm', margin: '0 auto 1mm', filter: 'grayscale(1) contrast(2)' }} />}
          <div style={{ fontWeight: 700, fontSize: '1.35em' }}>{name}</div>
          {address && (
            <>
              <div>-</div>
              <div>{address}</div>
            </>
          )}
          {invoice.branch.phone && <div dir="ltr">{invoice.branch.phone}</div>}
          {company?.taxNumber && (
            <div>
              {t('receipt.taxNumber')}: <span dir="ltr">{company.taxNumber}</span>
            </div>
          )}
          {settings.header && <div style={{ whiteSpace: 'pre-line' }}>{settings.header}</div>}
        </div>
        <div style={{ borderTop: '2px dotted #000', margin: '2mm 0 1.5mm' }} />

        {/* Invoice number box beside the details */}
        <div style={{ display: 'flex', gap: '2mm', alignItems: 'flex-start' }}>
          <div style={{ flex: 1, minWidth: 0, fontSize: '0.95em', lineHeight: 1.4 }}>
            {label(
              t('receipt.date'),
              <>
                <bdi dir="ltr">{stamp(invoice.postedAt, locale).digits}</bdi> {stamp(invoice.postedAt, locale).half}
              </>,
            )}
            {label(t('receipt.customer'), invoice.customer?.name ?? invoice.customerName ?? '')}
            {label(t('receipt.mobile'), phone ? <span dir="ltr">{phone.startsWith('20') ? `0${phone.slice(2)}` : phone}</span> : '')}
            {settings.showCashier && label(t('receipt.cashierEmployee'), invoice.createdByName ?? '')}
            {invoice.salespersonName && label(t('receipt.salesperson'), invoice.salespersonName)}
            {label(t('receipt.notes'), invoice.notes ?? '')}
          </div>
          <div
            style={{
              border: '1px solid #999',
              borderRadius: '1mm',
              minWidth: small ? '14mm' : '17mm',
              padding: '2mm 1.5mm',
              textAlign: 'center',
              fontWeight: 700,
              fontSize: invoice.number.length > 6 ? '1.2em' : '1.9em',
              alignSelf: 'center',
            }}
            dir="ltr"
          >
            {invoice.number}
          </div>
        </div>
        {(reprint || invoice.status === 'CANCELLED') && (
          <div style={{ textAlign: 'center', fontWeight: 700, marginTop: '1mm' }}>
            {invoice.status === 'CANCELLED' ? `*** ${t('receipt.cancelled')} ***` : `*** ${t('receipt.reprint')} ***`}
          </div>
        )}

        {/* Items */}
        <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: '1.5mm', tableLayout: 'fixed' }}>
          <colgroup>
            <col style={{ width: '34%' }} />
            <col style={{ width: '12%' }} />
            <col style={{ width: '12%' }} />
            <col style={{ width: '13%' }} />
            <col style={{ width: '10%' }} />
            <col style={{ width: '19%' }} />
          </colgroup>
          <thead>
            <tr>
              <th style={head}>{t('receipt.item')}</th>
              <th style={head}>{t('receipt.price')}</th>
              <th style={head}>{t('receipt.discountValue')}</th>
              <th style={head}>{t('receipt.afterDiscount')}</th>
              <th style={head}>{t('receipt.qtyShort')}</th>
              <th style={head}>{t('receipt.lineTotal')}</th>
            </tr>
          </thead>
          <tbody>
            {invoice.items.map((i) => {
              const perUnitDiscount = Number(i.lineDiscount) / i.quantity;
              const after = Number(i.unitPrice) - perUnitDiscount;
              return (
                <tr key={i.id} style={{ breakInside: 'avoid' }}>
                  <td style={{ ...cell, textAlign: 'start', fontWeight: 700, overflowWrap: 'anywhere' }}>{i.nameSnapshot}</td>
                  <td style={{ ...cell, fontWeight: 700 }}>{n(i.unitPrice)}</td>
                  <td style={cell}>{n(perUnitDiscount)}</td>
                  <td style={cell}>{n(after)}</td>
                  <td style={cell}>{i.quantity}</td>
                  <td style={{ ...cell, fontWeight: 700 }}>{n(Number(i.unitPrice) * i.quantity - Number(i.lineDiscount))}</td>
                </tr>
              );
            })}
          </tbody>
        </table>

        {/* Summary */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', columnGap: '3mm', rowGap: '0.5mm', marginTop: '3mm', fontWeight: 700 }}>
          {label(t('receipt.total'), n(invoice.subtotal))}
          {label(t('receipt.discount'), n(discount))}
          {label(t('receipt.itemsCount'), invoice.items.length)}
          {label(t('receipt.piecesCount'), invoice.items.reduce((a, i) => a + i.quantity, 0))}
          {credit > 0 && label(t('receipt.credit'), n(credit))}
          {voucher > 0 && label(`${t('receipt.voucher')} ${invoice.voucher?.code ?? ''}`, n(voucher))}
        </div>

        <div style={{ ...box, fontSize: '1.45em', marginTop: '2.5mm', background: '#f2f2f2' }}>
          {t('receipt.amountDue')} : {n(due)}
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr auto 1fr', gap: '1.5mm', alignItems: 'center', marginTop: '2mm', fontWeight: 700 }}>
          <span style={{ ...box, padding: '1mm' }}>{t('receipt.paid')} :</span>
          <span style={box}>{n(invoice.paidTotal)}</span>
          <span style={{ ...box, padding: '1mm' }}>{t('receipt.change')} :</span>
          <span style={box}>{n(invoice.changeDue)}</span>
        </div>

        {invoice.payments.length > 0 && (invoice.payments.length > 1 || invoice.payments[0]!.method.kind !== 'CASH') && (
          <div style={{ marginTop: '1.5mm', fontSize: '0.95em' }}>
            {invoice.payments.map((p) => (
              <div key={p.id} style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>{locale === 'en' ? p.method.nameEn : p.method.nameAr}</span>
                <span>{n(p.method.kind === 'CASH' ? Number(p.amount) + Number(invoice.changeDue) : p.amount)}</span>
              </div>
            ))}
          </div>
        )}

        {(settings.returnPolicy || settings.footer || company?.website || settings.qrUrl) && <div style={{ borderTop: '2px dotted #000', margin: '2.5mm 0 1.5mm' }} />}
        {settings.returnPolicy && <div style={{ textAlign: 'center', whiteSpace: 'pre-line', fontSize: '0.95em' }}>{settings.returnPolicy}</div>}
        {settings.footer && <div style={{ textAlign: 'center', fontWeight: 700, whiteSpace: 'pre-line' }}>{settings.footer}</div>}
        {company?.website && (
          <div style={{ textAlign: 'center' }} dir="ltr">
            {company.website.replace(/^https?:\/\//, '')}
          </div>
        )}
        {settings.qrUrl && (
          <div style={{ textAlign: 'center', breakInside: 'avoid', marginTop: '1mm' }}>
            <QrCode text={settings.qrUrl} style={{ width: '26mm', height: '26mm', margin: '0 auto', display: 'block' }} />
            {settings.qrCaption && <div style={{ fontWeight: 700 }}>{settings.qrCaption}</div>}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Print-only layer. Thermal paper: the page is exactly as long as the receipt (measured), so the printer feeds one
 * continuous strip and never cuts a long invoice into pages.
 */
export function ReceiptPrintArea({ invoice, settings, reprint }: { invoice: Invoice; settings: ReceiptSettings & { qrUrl?: string | null }; reprint?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [heightMm, setHeightMm] = useState(200);
  const thermal = settings.paper !== 'A4';
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !thermal) return;
    const measure = () => setHeightMm(Math.ceil((el.getBoundingClientRect().height * 25.4) / 96) + 3);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [thermal]);
  const page = thermal ? `${WIDTH_MM[settings.paper]}mm ${heightMm}mm` : 'A4';
  return createPortal(
    <div id="receipt-print-area">
      <style>{`
        @media screen { #receipt-print-area { position: fixed; top: 0; left: -10000px; visibility: hidden; pointer-events: none; } }
        @media print {
          @page { size: ${page}; margin: ${thermal ? '0' : '10mm'}; }
          html, body { margin: 0 !important; padding: 0 !important; background: #fff !important; }
          body > *:not(#receipt-print-area) { display: none !important; }
          #receipt-print-area { position: static; visibility: visible; }
          #receipt-print-area * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
        }
      `}</style>
      <div ref={ref}>
        <ReceiptView invoice={invoice} settings={settings} reprint={reprint} />
      </div>
    </div>,
    document.body,
  );
}
