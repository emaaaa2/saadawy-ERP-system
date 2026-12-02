import { useMutation, useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast } from '@/auth/auth';
import { ProductPicker, type Picked } from '@/catalog/ProductPicker';
import { nameOf, variantLabel } from '@/catalog/types';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import type { Locale } from '@/i18n';

type AdjType = 'DAMAGE' | 'LOSS' | 'EXPIRED' | 'ADJUSTMENT';
interface Line extends Picked {
  quantity: string;
  batchNumber: string;
  expiryDate: string;
}

/** Documented stock change (R13): every line becomes a movement + journal entry; a reason is mandatory. */
export function AdjustmentDialog({ initial = [], onClose, onDone }: { initial?: Picked[]; onClose: () => void; onDone?: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const [type, setType] = useState<AdjType>('DAMAGE');
  const [reason, setReason] = useState('');
  const [lines, setLines] = useState<Line[]>(initial.map((p) => ({ ...p, quantity: '1', batchNumber: '', expiryDate: '' })));
  const [errors, setErrors] = useState<Record<string, string>>({});

  const add = (p: Picked) =>
    setLines((ls) =>
      ls.some((l) => l.variant.id === p.variant.id)
        ? ls.map((l) => (l.variant.id === p.variant.id ? { ...l, quantity: String(Number(l.quantity || 0) + 1) } : l))
        : [...ls, { ...p, quantity: '1', batchNumber: '', expiryDate: '' }],
    );

  const save = useMutation({
    mutationFn: () =>
      api.post<{ number: string }>('/inventory/adjustments', {
        type,
        reason,
        lines: lines.map((l) => {
          const qty = Number(l.quantity);
          return {
            variantId: l.variant.id,
            quantity: qty,
            // Stock added to an expiry-tracked product needs its batch.
            ...(type === 'ADJUSTMENT' && qty > 0 && l.product.tracksExpiry ? { batch: { batchNumber: l.batchNumber, expiryDate: l.expiryDate || null } } : {}),
          };
        }),
      }),
    onSuccess: (r) => {
      toast.success(t('inventory.posted', { number: r.number }));
      void qc.invalidateQueries({ queryKey: ['inventory'] });
      void qc.invalidateQueries({ queryKey: ['products'] });
      void qc.invalidateQueries({ queryKey: ['product'] });
      onDone?.();
      onClose();
    },
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });

  const needsBatch = (l: Line) => type === 'ADJUSTMENT' && Number(l.quantity) > 0 && l.product.tracksExpiry;
  const setLine = (l: Line, patch: Partial<Line>) => setLines((ls) => ls.map((x) => (x === l ? { ...x, ...patch } : x)));

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t('inventory.newAdjustment')}</DialogTitle>
          <DialogDescription>{t('inventory.qtyHint')}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('inventory.adjType')}>
            <Select value={type} onChange={(e) => setType(e.target.value as AdjType)}>
              <option value="DAMAGE">{t('inventory.typeDamage')}</option>
              <option value="LOSS">{t('inventory.typeLoss')}</option>
              <option value="EXPIRED">{t('inventory.typeExpired')}</option>
              <option value="ADJUSTMENT">{t('inventory.typeAdjustment')}</option>
            </Select>
          </Field>
          <Field label={t('inventory.reasonRequired')} error={errors.reason}>
            <Input value={reason} onChange={(e) => setReason(e.target.value)} required />
          </Field>
        </div>
        <ProductPicker onPick={add} placeholder={t('inventory.addLine')} autoFocus={initial.length === 0} />
        {lines.length > 0 && (
          <Table>
            <thead>
              <Tr className="hover:bg-transparent">
                <Th>{t('catalog.name')}</Th>
                <Th>{t('catalog.available')}</Th>
                <Th className="w-28">{t('catalog.quantity')}</Th>
                <Th />
              </Tr>
            </thead>
            <tbody>
              {lines.map((l) => (
                <Tr key={l.variant.id}>
                  <Td>
                    <span className="me-1 text-xs text-stone-500 tabular">{l.product.code}</span>
                    {nameOf(l.product, locale)}
                    {!l.variant.isDefault && <span className="text-stone-500"> — {variantLabel(l.variant, locale)}</span>}
                    {needsBatch(l) && (
                      <div className="mt-1 grid grid-cols-2 gap-2">
                        <Input dir="ltr" placeholder={t('form.batchNumber')} value={l.batchNumber} onChange={(e) => setLine(l, { batchNumber: e.target.value })} />
                        <Input type="date" dir="ltr" value={l.expiryDate} onChange={(e) => setLine(l, { expiryDate: e.target.value })} />
                      </div>
                    )}
                  </Td>
                  <Td className="tabular">{l.variant.available}</Td>
                  <Td>
                    <Input type="number" dir="ltr" min={type === 'ADJUSTMENT' ? undefined : 1} value={l.quantity} onChange={(e) => setLine(l, { quantity: e.target.value })} />
                  </Td>
                  <Td>
                    <Button variant="ghost" size="icon" onClick={() => setLines((ls) => ls.filter((x) => x !== l))}>
                      <X />
                    </Button>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            variant={type === 'ADJUSTMENT' ? 'default' : 'destructive'}
            disabled={save.isPending || !reason.trim() || lines.length === 0 || lines.some((l) => !Number(l.quantity))}
            onClick={() => save.mutate()}
          >
            {t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
