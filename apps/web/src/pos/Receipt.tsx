import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { formatDateTime, type Locale } from '@/i18n';
import { formatMoney } from '@/lib/format';
import { useCompany, type Invoice, type ReceiptSettings } from './types';

/** Receipt body (R10): shown on screen and printed. Same layout for 58 / 80 mm thermal paper and A4. */
export function ReceiptView({ invoice, settings, reprint }: { invoice: Invoice; settings: ReceiptSettings; reprint?: boolean }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const company = useCompany().data;
  const width = settings.paper === 'A4' ? '190mm' : settings.paper === '58' ? '54mm' : '74mm';
  const fs = settings.paper === '58' ? '8.5pt' : '9.5pt';
  const row = { display: 'flex', justifyContent: 'space-between', gap: '2mm' } as const;
  const discount = Number(invoice.lineDiscountTotal) + Number(invoice.invoiceDiscountTotal);
  return (
    <div dir={i18n.dir()} style={{ width, fontSize: fs, lineHeight: 1.35, color: '#000', background: '#fff', fontFamily: 'Alexandria Variable, Inter Variable, sans-serif', padding: '2mm' }}>
      <div style={{ textAlign: 'center' }}>
        {settings.showLogo && <img src="/brand/logo-trimmed.svg" alt="" style={{ height: settings.paper === '58' ? '14mm' : '18mm', margin: '0 auto', filter: 'grayscale(1) contrast(2)' }} />}
        <div style={{ fontWeight: 700 }}>{invoice.branch.nameAr}</div>
        {invoice.branch.address && <div>{invoice.branch.address}</div>}
        {invoice.branch.phone && <div dir="ltr">{invoice.branch.phone}</div>}
        {company?.taxNumber && <div>{t('receipt.taxNumber')}: <span dir="ltr">{company.taxNumber}</span></div>}
        {company?.commercialRegister && <div>{t('receipt.commercialRegister')}: <span dir="ltr">{company.commercialRegister}</span></div>}
        {settings.header && <div style={{ whiteSpace: 'pre-line' }}>{settings.header}</div>}
        <div style={{ fontWeight: 700, marginTop: '1mm' }}>
          {t('receipt.invoice')} {invoice.number}
        </div>
        {reprint && <div style={{ fontWeight: 700 }}>*** {t('receipt.reprint')} ***</div>}
        {invoice.status === 'CANCELLED' && <div style={{ fontWeight: 700 }}>*** {t('receipt.cancelled')} ***</div>}
        <div>{formatDateTime(invoice.postedAt, locale)}</div>
      </div>
      <div style={{ borderTop: '1px dashed #000', margin: '1.5mm 0' }} />
      {settings.showCashier && invoice.createdByName && (
        <div style={row}>
          <span>{t('receipt.cashier')}</span>
          <span>{invoice.createdByName}</span>
        </div>
      )}
      {invoice.salespersonName && (
        <div style={row}>
          <span>{t('receipt.salesperson')}</span>
          <span>{invoice.salespersonName}</span>
        </div>
      )}
      {(invoice.customer || invoice.customerName) && (
        <div style={row}>
          <span>{t('receipt.customer')}</span>
          <span>{invoice.customer?.name ?? invoice.customerName}</span>
        </div>
      )}
      <div style={{ borderTop: '1px dashed #000', margin: '1.5mm 0' }} />
      {invoice.items.map((i) => (
        <div key={i.id} style={{ marginBottom: '1mm' }}>
          <div>{i.nameSnapshot}</div>
          <div style={row}>
            <span dir="ltr">
              {i.quantity} × {Number(i.unitPrice).toFixed(2)}
              {Number(i.lineDiscount) > 0 ? ` − ${Number(i.lineDiscount).toFixed(2)}` : ''}
            </span>
            <span>{Number(Number(i.unitPrice) * i.quantity - Number(i.lineDiscount)).toFixed(2)}</span>
          </div>
        </div>
      ))}
      <div style={{ borderTop: '1px dashed #000', margin: '1.5mm 0' }} />
      <div style={row}>
        <span>{t('receipt.total')}</span>
        <span>{formatMoney(invoice.subtotal, locale)}</span>
      </div>
      {discount > 0 && (
        <div style={row}>
          <span>{t('receipt.discount')}</span>
          <span>− {formatMoney(discount, locale)}</span>
        </div>
      )}
      <div style={{ ...row, fontWeight: 700, fontSize: `calc(${fs} * 1.25)` }}>
        <span>{t('receipt.net')}</span>
        <span>{formatMoney(invoice.grandTotal, locale)}</span>
      </div>
      {Number(invoice.creditTotal) > 0 && (
        <div style={row}>
          <span>{t('receipt.credit')}</span>
          <span>{formatMoney(invoice.creditTotal, locale)}</span>
        </div>
      )}
      {invoice.payments.map((p) => (
        <div key={p.id} style={row}>
          <span>{locale === 'en' ? p.method.nameEn : p.method.nameAr}</span>
          <span>{formatMoney(p.method.kind === 'CASH' ? Number(p.amount) + Number(invoice.changeDue) : p.amount, locale)}</span>
        </div>
      ))}
      {Number(invoice.changeDue) > 0 && (
        <div style={{ ...row, fontWeight: 700 }}>
          <span>{t('receipt.change')}</span>
          <span>{formatMoney(invoice.changeDue, locale)}</span>
        </div>
      )}
      <div style={{ borderTop: '1px dashed #000', margin: '1.5mm 0' }} />
      {settings.returnPolicy && <div style={{ textAlign: 'center', whiteSpace: 'pre-line' }}>{settings.returnPolicy}</div>}
      {settings.footer && <div style={{ textAlign: 'center', fontWeight: 700, whiteSpace: 'pre-line' }}>{settings.footer}</div>}
      {company?.website && <div style={{ textAlign: 'center' }} dir="ltr">{company.website.replace(/^https?:\/\//, '')}</div>}
      <div style={{ textAlign: 'center', marginTop: '1mm' }} dir="ltr">
        Saadawy Store
      </div>
    </div>
  );
}

/** Print-only layer, sized for the receipt paper. */
export function ReceiptPrintArea({ invoice, settings, reprint }: { invoice: Invoice; settings: ReceiptSettings; reprint?: boolean }) {
  const page = settings.paper === 'A4' ? 'A4' : `${settings.paper}mm auto`;
  return createPortal(
    <div id="receipt-print-area">
      <style>{`
        @media screen { #receipt-print-area { display: none; } }
        @media print {
          @page { size: ${page}; margin: ${settings.paper === 'A4' ? '10mm' : '0'}; }
          html, body { margin: 0 !important; padding: 0 !important; background: #fff !important; }
          body > *:not(#receipt-print-area) { display: none !important; }
        }
      `}</style>
      <ReceiptView invoice={invoice} settings={settings} reprint={reprint} />
    </div>,
    document.body,
  );
}
