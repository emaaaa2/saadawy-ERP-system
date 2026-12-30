import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Undo2, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api, ApiError } from '@/api';
import { errorToast } from '@/auth/auth';
import { ProductPicker } from '@/catalog/ProductPicker';
import { nameOf, variantLabel } from '@/catalog/types';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import type { Locale } from '@/i18n';
import { formatMoney } from '@/lib/format';
import { ApprovalDialog } from './ApprovalDialog';
import { VOUCHER } from './InvoicesPages';
import { defaultVoucherExpiry, newKey, usePaymentMethods } from './types';

export interface ReturnItem {
  variantId: string;
  name: string;
  price: string;
}
type Condition = 'SELLABLE' | 'DAMAGED' | 'EXPIRED';

/** Return by item code when there is no invoice: today's sale price, and a supervisor approves every one. */
export function ReturnWithoutInvoiceDialog({ initial, onClose, onDone }: { initial: ReturnItem[]; onClose: () => void; onDone: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const methods = usePaymentMethods();
  const key = useMemo(() => newKey(), []);
  const [lines, setLines] = useState(initial.map((i) => ({ ...i, qty: '1', condition: 'SELLABLE' as Condition })));
  const [reason, setReason] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [refundMethodId, setRefundMethodId] = useState('');
  const [voucherExpiry, setVoucherExpiry] = useState(defaultVoucherExpiry);
  const [asking, setAsking] = useState(false);
  const asVoucher = refundMethodId === VOUCHER;
  const total = lines.reduce((a, l) => a + Number(l.price) * (Number(l.qty) || 0), 0);
  const valid = lines.length > 0 && lines.every((l) => Number.isInteger(Number(l.qty)) && Number(l.qty) > 0) && reason.trim().length >= 3;
  const patch = (n: number, p: Partial<(typeof lines)[number]>) => setLines((ls) => ls.map((l, j) => (j === n ? { ...l, ...p } : l)));

  const save = useMutation({
    mutationFn: (approvalToken: string) =>
      api.post<{ number: string; voucherCode: string | null; voucherRefund: string }>(
        '/returns/without-invoice',
        {
          lines: lines.map((l) => ({ variantId: l.variantId, quantity: Number(l.qty), condition: l.condition })),
          reason,
          customerName: customerName.trim() || null,
          customerPhone: customerPhone.trim() || null,
          refundMethodId: asVoucher ? null : refundMethodId || null,
          voucherExpiresAt: asVoucher ? voucherExpiry : null,
          approvalToken,
        },
        { 'Idempotency-Key': key },
      ),
    onSuccess: (r) => {
      toast.success(t('returns.done', { number: r.number }));
      if (r.voucherCode) toast.success(t('vouchers.issuedOnReturn', { code: r.voucherCode, amount: formatMoney(r.voucherRefund, locale) }), { duration: 15_000 });
      for (const k of ['returns', 'pos-current', 'products', 'product']) void qc.invalidateQueries({ queryKey: [k] });
      onDone();
      onClose();
    },
    onError: (e) => {
      if (e instanceof ApiError && e.code === 'RETURN_APPROVAL_REQUIRED') setAsking(true);
      else errorToast(e, t('common.error'));
    },
  });

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t('returnsList.withoutTitle')}</DialogTitle>
          <DialogDescription>{t('returnsList.withoutHint')}</DialogDescription>
        </DialogHeader>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th>{t('pos.item')}</Th>
              <Th>{t('pos.price')}</Th>
              <Th className="w-24">{t('returns.qty')}</Th>
              <Th className="w-40">{t('returns.condition')}</Th>
              <Th className="w-10" />
            </Tr>
          </thead>
          <tbody>
            {lines.map((l, n) => (
              <Tr key={l.variantId}>
                <Td>{l.name}</Td>
                <Td className="tabular">{formatMoney(l.price, locale)}</Td>
                <Td>
                  <Input type="number" min={1} dir="ltr" aria-label={t('returns.qty')} value={l.qty} onChange={(e) => patch(n, { qty: e.target.value })} />
                </Td>
                <Td>
                  <Select aria-label={t('returns.condition')} value={l.condition} onChange={(e) => patch(n, { condition: e.target.value as Condition })}>
                    {(['SELLABLE', 'DAMAGED', 'EXPIRED'] as const).map((c) => (
                      <option key={c} value={c}>
                        {t(`returns.${c}`)}
                      </option>
                    ))}
                  </Select>
                </Td>
                <Td>
                  <Button variant="ghost" size="icon" aria-label={t('common.delete')} onClick={() => setLines((ls) => ls.filter((x) => x !== l))}>
                    <X />
                  </Button>
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
        <ProductPicker
          placeholder={t('returnsList.addItem')}
          onPick={(p) =>
            setLines((ls) => {
              const at = ls.findIndex((l) => l.variantId === p.variant.id);
              if (at >= 0) return ls.map((l, j) => (j === at ? { ...l, qty: String((Number(l.qty) || 0) + 1) } : l));
              const vl = variantLabel(p.variant, locale);
              return [...ls, { variantId: p.variant.id, name: `${nameOf(p.product, locale)}${vl ? ` — ${vl}` : ''}`, price: p.variant.salePrice, qty: '1', condition: 'SELLABLE' }];
            })
          }
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('returns.reason')}>
            <Input value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} required />
          </Field>
          <Field label={t('returns.refundMethod')}>
            <Select value={refundMethodId} onChange={(e) => setRefundMethodId(e.target.value)}>
              {methods.data?.map((m) => (
                <option key={m.id} value={m.kind === 'CASH' ? '' : m.id}>
                  {locale === 'en' ? m.nameEn : m.nameAr}
                </option>
              ))}
              <option value={VOUCHER}>{t('vouchers.refundAsVoucher')}</option>
            </Select>
          </Field>
          <Field label={t('returnsList.customerName')}>
            <Input value={customerName} maxLength={120} placeholder={t('returnsList.optional')} onChange={(e) => setCustomerName(e.target.value)} />
          </Field>
          <Field label={t('returnsList.customerPhone')}>
            <Input dir="ltr" inputMode="tel" maxLength={30} placeholder={t('returnsList.optional')} value={customerPhone} onChange={(e) => setCustomerPhone(e.target.value)} />
          </Field>
          {asVoucher && (
            <Field label={t('vouchers.expiresAt')}>
              <Input type="date" dir="ltr" value={voucherExpiry} min={new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' })} onChange={(e) => setVoucherExpiry(e.target.value)} />
            </Field>
          )}
        </div>
        <div className="rounded-lg bg-tint/30 p-3 text-sm">
          {asVoucher ? t('vouchers.customerGetsVoucher') : t('returns.customerGets')}: <b className="tabular text-red-700">{formatMoney(total, locale)}</b>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button variant="destructive" disabled={save.isPending || !valid} onClick={() => setAsking(true)}>
            <Undo2 />
            {t('returns.submit')}
          </Button>
        </DialogFooter>
        {asking && (
          <ApprovalDialog permission="sales.return.create" reason={`${t('returnsList.withoutTitle')} — ${formatMoney(total, locale)}`} onClose={() => setAsking(false)} onApproved={(tok) => save.mutate(tok)} />
        )}
      </DialogContent>
    </Dialog>
  );
}
