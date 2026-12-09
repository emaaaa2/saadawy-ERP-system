import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast } from '@/auth/auth';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, Input, Select } from '@/components/ui/primitives';
import type { Locale } from '@/i18n';
import { formatMoney } from '@/lib/format';
import { useFinancialAccounts } from './types';

/** Supplier payment from a cash box (optionally applied to one invoice). The server refuses to overdraw the box. */
export function PaymentDialog({
  title,
  path,
  suggested,
  hint,
  successKey = 'purchases.paid_ok',
  onClose,
}: {
  title: string;
  hint?: string;
  successKey?: string;
  /** `/suppliers/:id/payments` or `/purchases/:id/payments` */
  path: string;
  suggested?: string;
  onClose: () => void;
}) {
  // Also used for refunds from a supplier (`/suppliers/:id/refunds`): same fields, money comes in instead.
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const accounts = useFinancialAccounts();
  const [accountId, setAccountId] = useState('');
  const [amount, setAmount] = useState(suggested && Number(suggested) > 0 ? suggested : '');
  const [reference, setReference] = useState('');
  const [notes, setNotes] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const account = accountId || accounts.data?.[0]?.id || '';

  const pay = useMutation({
    mutationFn: () => api.post<{ number: string }>(path, { accountId: account, amount, reference: reference || null, notes: notes || null }),
    onSuccess: (r) => {
      toast.success(t(successKey as never, { number: r.number }));
      for (const k of ['purchase', 'purchases', 'supplier', 'suppliers', 'supplier-statement', 'supplier-payments', 'financial-accounts']) void qc.invalidateQueries({ queryKey: [k] });
      onClose();
    },
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {hint && <p className="text-sm text-stone-600">{hint}</p>}
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            setErrors({});
            pay.mutate();
          }}
        >
          <Field label={t('purchases.account')} error={errors.accountId}>
            <Select value={account} onChange={(e) => setAccountId(e.target.value)}>
              {accounts.data?.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                  {a.balance !== null ? ` — ${formatMoney(a.balance, locale)}` : ''}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t('purchases.amount')} error={errors.amount}>
            <Input dir="ltr" inputMode="decimal" autoFocus value={amount} onChange={(e) => setAmount(e.target.value)} required />
          </Field>
          <Field label={t('purchases.reference')}>
            <Input dir="ltr" value={reference} onChange={(e) => setReference(e.target.value)} />
          </Field>
          <Field label={t('suppliers.notes')}>
            <Input value={notes} onChange={(e) => setNotes(e.target.value)} />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={pay.isPending || !account || !amount}>
              {t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
