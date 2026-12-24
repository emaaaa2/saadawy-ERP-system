import { printWhenReady } from '@/components/PrintArea';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Banknote, CreditCard, IdCard, Minus, PauseCircle, Plus, Printer, RotateCcw, Smartphone, Ticket, Trash2, UserRound, Wallet, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { computeInvoice, type DiscountInput } from '@saadawy/shared';
import { api, ApiError, boundDevice, DEVICE_KEY } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import { ProductPicker, type Picked } from '@/catalog/ProductPicker';
import { nameOf, variantLabel } from '@/catalog/types';
import { Button } from '@/components/ui/button';
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle, Field, Input, Select } from '@/components/ui/primitives';
import { formatDateTime, type Locale } from '@/i18n';
import { formatDate, formatMoney } from '@/lib/format';
import { cn } from '@/lib/utils';
import { ApprovalDialog } from './ApprovalDialog';
import { ReceiptPrintArea, ReceiptView } from './Receipt';
import { newKey, usePaymentMethods, useReceiptSettings, usePosRules, type Device, type Invoice, type InvoiceForEdit, type PaymentMethod, type PurchaseVoucher, type ShiftSummary } from './types';

interface CartLine {
  key: string;
  variantId: string;
  name: string;
  code: number;
  unitPrice: string;
  available: number | null;
  quantity: number;
  discountPct: string;
  /** Editing an issued invoice only: its line there, and a discount given as an amount. */
  itemId?: string;
  discountType?: 'PERCENT' | 'AMOUNT';
}

const lineDiscount = (l: CartLine): DiscountInput => (l.discountPct ? { type: l.discountType ?? 'PERCENT', value: l.discountPct } : null);

/** A stored line discount as a percentage when that gives exactly the same amount, otherwise as an amount. */
function discountOf(i: { unitPrice: string; quantity: number; lineDiscount: string }): Pick<CartLine, 'discountPct' | 'discountType'> {
  const amount = Number(i.lineDiscount);
  if (!amount) return { discountPct: '', discountType: 'PERCENT' };
  const pct = String(Math.round((amount / (Number(i.unitPrice) * i.quantity)) * 10_000) / 100);
  const same = computeInvoice([{ key: 'x', quantity: i.quantity, unitPrice: i.unitPrice, discount: { type: 'PERCENT', value: pct } }]).lineDiscountTotal.equals(i.lineDiscount);
  return same ? { discountPct: pct, discountType: 'PERCENT' } : { discountPct: i.lineDiscount, discountType: 'AMOUNT' };
}
interface CustomerRef {
  id?: string;
  name: string;
  phone: string;
}
interface Current {
  device: { id: string; code: string; name: string; branchName: string };
  shift: ShiftSummary | null;
  /** The signed-in cashier's own cash box here (null until their first shift makes it). */
  myBox: { id: string; name: string; balance: string } | null;
}

const methodIcon = (kind: string) => (kind === 'CASH' ? <Banknote /> : kind === 'CARD' ? <CreditCard /> : kind === 'INSTAPAY' ? <Smartphone /> : <Wallet />);

export function PosPage() {
  const { t } = useTranslation();
  const [device, setDevice] = useState(boundDevice());
  const current = useQuery({
    queryKey: ['pos-current', device],
    queryFn: ({ signal }) => api.get<Current>('/shifts/current', signal),
    enabled: !!device,
    retry: false,
  });

  if (!device || (current.error instanceof ApiError && current.error.code === 'DEVICE_REQUIRED')) {
    return (
      <DeviceSetup
        onBound={(id) => {
          localStorage.setItem(DEVICE_KEY, id);
          setDevice(id);
        }}
      />
    );
  }
  if (current.isPending) return <p className="p-6 text-sm text-stone-500">{t('common.loading')}</p>;
  if (current.error) return <p className="p-6 text-sm text-red-700">{current.error.message}</p>;
  if (!current.data.shift) return <OpenShift current={current.data} onUnbind={() => (localStorage.removeItem(DEVICE_KEY), setDevice(null))} />;
  return <Till current={current.data as Current & { shift: ShiftSummary }} />;
}

function DeviceSetup({ onBound }: { onBound: (id: string) => void }) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const qc = useQueryClient();
  const devices = useQuery({ queryKey: ['devices'], queryFn: ({ signal }) => api.get<Device[]>('/devices', signal) });
  const [chosen, setChosen] = useState('');
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const create = useMutation({
    mutationFn: () => api.post<Device>('/devices', { code, name }),
    onSuccess: (d) => {
      void qc.invalidateQueries({ queryKey: ['devices'] });
      onBound(d.id);
    },
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });
  return (
    <div className="mx-auto grid max-w-2xl gap-4 pt-6">
      <Card>
        <CardHeader>
          <CardTitle>{t('pos.setupTitle')}</CardTitle>
          <CardDescription>{t('pos.setupHint')}</CardDescription>
        </CardHeader>
        <CardContent className="flex gap-2">
          <Select value={chosen} onChange={(e) => setChosen(e.target.value)}>
            <option value="">{t('pos.chooseDevice')}</option>
            {devices.data
              ?.filter((d) => d.status === 'ACTIVE')
              .map((d) => (
                <option key={d.id} value={d.id}>
                  {d.code} — {d.name} ({d.branch.nameAr})
                </option>
              ))}
          </Select>
          <Button disabled={!chosen} onClick={() => onBound(chosen)}>
            {t('pos.bind')}
          </Button>
        </CardContent>
      </Card>
      {can('settings.manage') && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('pos.newDevice')}</CardTitle>
            <CardDescription>{t('pos.deviceHint')}</CardDescription>
          </CardHeader>
          <CardContent>
            <form
              className="grid gap-3 sm:grid-cols-[1fr_2fr_auto] sm:items-end"
              onSubmit={(e) => {
                e.preventDefault();
                setErrors({});
                create.mutate();
              }}
            >
              <Field label={t('pos.deviceCode')} error={errors.code}>
                <Input dir="ltr" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} required />
              </Field>
              <Field label={t('pos.deviceName')} error={errors.name}>
                <Input value={name} onChange={(e) => setName(e.target.value)} required />
              </Field>
              <Button type="submit" disabled={create.isPending}>
                <Plus />
                {t('common.add')}
              </Button>
            </form>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function OpenShift({ current, onUnbind }: { current: Current; onUnbind: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const { can } = useAuth();
  const box = current.myBox;
  const [counted, setCounted] = useState('');
  const open = useMutation({
    mutationFn: () => api.post('/shifts/open', { countedCash: counted || '0' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['pos-current'] }),
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <div className="mx-auto max-w-md pt-10">
      <Card>
        <CardHeader>
          <CardTitle>
            {t('pos.openShiftTitle')} — {current.device.code} {current.device.name}
          </CardTitle>
          <CardDescription>{t('pos.openShiftHint')}</CardDescription>
        </CardHeader>
        <CardContent>
          {can('shifts.manage') ? (
            <form
              className="grid gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                open.mutate();
              }}
            >
              {box ? (
                <p className="text-sm text-stone-500">
                  {box.name} — {t('pos.systemCash')}: <span className="tabular">{formatMoney(box.balance, locale)}</span>
                </p>
              ) : (
                <p className="text-sm text-stone-500">{t('pos.newUserBox')}</p>
              )}
              <Field label={t('pos.countedCash')}>
                <Input dir="ltr" inputMode="decimal" autoFocus className="h-12 text-lg" value={counted} onChange={(e) => setCounted(e.target.value)} placeholder="0.00" />
              </Field>
              <Button type="submit" size="lg" disabled={open.isPending}>
                {t('pos.openShift')}
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={onUnbind}>
                {t('pos.changeDevice')}
              </Button>
            </form>
          ) : (
            <p className="text-sm text-red-700">{t('pos.noShiftPermission')}</p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function Till({ current }: { current: Current & { shift: ShiftSummary } }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const { can } = useAuth();
  const qc = useQueryClient();
  const [lines, setLines] = useState<CartLine[]>([]);
  const [invDisc, setInvDisc] = useState<{ type: 'PERCENT' | 'AMOUNT'; value: string }>({ type: 'AMOUNT', value: '' });
  const [customer, setCustomer] = useState<CustomerRef | null>(null);
  // Kept across sales: the same salesperson usually serves several customers in a row.
  const [salespersonId, setSalespersonId] = useState('');
  // Shown while selling, like the old system; refreshed often so another till's sale moves it on.
  const nextNumber = useQuery({
    queryKey: ['pos', 'next-number'],
    queryFn: ({ signal }) => api.get<{ number: string }>('/pos/next-number', signal),
    refetchInterval: 3000,
  });
  const salespeople = useQuery({ queryKey: ['pos', 'salespeople'], queryFn: ({ signal }) => api.get<{ id: string; code: number; name: string }[]>('/pos/salespeople', signal), staleTime: 5 * 60_000 });
  const [heldId, setHeldId] = useState<string | null>(null);
  // Purchase voucher the cashier activated for this sale (never applied on its own).
  const [voucher, setVoucher] = useState<{ code: string; amount: string } | null>(null);
  const [dialog, setDialog] = useState<'pay' | 'held' | 'clear' | 'customer' | null>(null);
  const [sold, setSold] = useState<Invoice | null>(null);
  const idemKey = useRef(newKey());
  // An issued invoice opened for editing from the number box (admins only).
  const [editing, setEditing] = useState<InvoiceForEdit | null>(null);
  const [params, setParams] = useSearchParams();

  const add = useCallback((p: Picked) => {
    setLines((ls) => {
      const found = ls.find((l) => l.variantId === p.variant.id);
      if (found) return ls.map((l) => (l === found ? { ...l, quantity: l.quantity + 1 } : l));
      const label = variantLabel(p.variant, locale);
      return [
        ...ls,
        {
          key: crypto.randomUUID(),
          variantId: p.variant.id,
          name: `${nameOf(p.product, locale)}${label ? ` — ${label}` : ''}`,
          code: p.product.code,
          unitPrice: p.variant.salePrice,
          available: p.variant.available,
          quantity: 1,
          discountPct: '',
        },
      ];
    });
  }, [locale]);

  const calc = useMemo(() => {
    try {
      return computeInvoice(
        lines.map((l) => ({ key: l.key, quantity: l.quantity, unitPrice: l.unitPrice, discount: lineDiscount(l) })),
        (invDisc.value ? { type: invDisc.type, value: invDisc.value } : null) as DiscountInput,
      );
    } catch {
      return null;
    }
  }, [lines, invDisc]);

  const grand = calc ? Number(calc.grandTotal.toFixed(2)) : 0;
  // Goods of an exchange that already paid part of the invoice being edited.
  const credit = Number(editing?.invoice.creditTotal ?? 0);
  const voucherUsed = voucher ? Math.max(0, Math.min(Number(voucher.amount), grand - credit)) : 0;
  const toPay = Math.max(0, Math.round((grand - credit - voucherUsed) * 100) / 100);

  // The salesperson chosen for new sales, put back when editing ends.
  const saleSalesperson = useRef<string | null>(null);

  const reset = useCallback(() => {
    setLines([]);
    setInvDisc({ type: 'AMOUNT', value: '' });
    setCustomer(null);
    setVoucher(null);
    setHeldId(null);
    setEditing(null);
    setSalespersonId((s) => (saleSalesperson.current === null ? s : saleSalesperson.current));
    saleSalesperson.current = null;
    idemKey.current = newKey();
    setTimeout(() => document.getElementById('pos-scan')?.focus(), 50);
  }, []);

  const openIssued = useMutation({
    mutationFn: (number: string) => api.get<InvoiceForEdit>(`/pos/invoices/by-number/${encodeURIComponent(number)}`),
    onSuccess: (e) => {
      const inv = e.invoice;
      setLines(
        inv.items.map((i) => ({
          key: i.id,
          itemId: i.id,
          variantId: i.variantId,
          name: i.nameSnapshot,
          code: i.variant.product.code,
          unitPrice: i.unitPrice,
          // This invoice's own pieces are free to keep.
          available: (e.stock[i.variantId] ?? 0) + inv.items.reduce((a, x) => a + (x.variantId === i.variantId ? x.quantity : 0), 0),
          quantity: i.quantity,
          ...discountOf(i),
        })),
      );
      setInvDisc(inv.invoiceDiscountType ? { type: inv.invoiceDiscountType, value: inv.invoiceDiscountValue ?? '' } : { type: 'AMOUNT', value: '' });
      setCustomer(inv.customerName || inv.customerPhone ? { name: inv.customerName ?? '', phone: inv.customerPhone ? `0${inv.customerPhone.slice(2)}` : '' } : null);
      setVoucher(inv.voucher && Number(inv.voucherApplied) > 0 ? { code: inv.voucher.code, amount: inv.voucher.amount } : null);
      setHeldId(null);
      saleSalesperson.current = salespersonId;
      setSalespersonId(inv.salespersonId ?? '');
      setEditing(e);
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  const openNumber = (number: string) => {
    if (editing && number === editing.invoice.number) return;
    // Never drop a sale (or an unsaved edit) that is on the screen.
    if (editing || lines.length) toast.error(t(editing ? 'pos.finishEditFirst' : 'pos.finishSaleFirst'));
    else openIssued.mutate(number);
  };
  // "Edit" on the invoice page opens the till with ?edit=<number>.
  const wanted = params.get('edit');
  useEffect(() => {
    if (!wanted) return;
    setParams({}, { replace: true });
    openNumber(wanted);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted]);

  const hold = useMutation({
    mutationFn: () =>
      api.post('/pos/held', {
        lines: lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity, discount: l.discountPct ? { type: 'PERCENT', value: l.discountPct } : null })),
        invoiceDiscount: invDisc.value ? invDisc : null,
        customer: customer ? { id: customer.id ?? null, name: customer.name || null, phone: customer.phone || null } : null,
        label: customer?.name || null,
      }),
    onSuccess: () => {
      toast.success(t('common.saved'));
      void qc.invalidateQueries({ queryKey: ['held'] });
      reset();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });

  // Keyboard shortcuts (R04/R10).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (dialog || sold) return;
      if (e.key === 'F2') {
        e.preventDefault();
        document.getElementById('pos-scan')?.focus();
      } else if (e.key === 'F3') {
        e.preventDefault();
        document.getElementById('pos-name')?.focus();
      } else if (e.key === 'F4' && lines.length) {
        e.preventDefault();
        setDialog('pay');
      } else if (e.key === 'F8' && lines.length && !editing) {
        e.preventDefault();
        hold.mutate();
      } else if (e.key === 'Escape' && lines.length) {
        setDialog('clear');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dialog, sold, lines.length, hold, editing]);

  const upd = (l: CartLine, patch: Partial<CartLine>) => setLines((ls) => ls.map((x) => (x === l ? { ...x, ...patch } : x)));
  const units = lines.reduce((a, l) => a + l.quantity, 0);

  return (
    <div className="-m-4 grid grid-cols-1 gap-0 md:-m-6 lg:h-[calc(100vh-3.5rem)] lg:grid-cols-[1fr_380px]">
      {/* Cart */}
      <div className="flex min-w-0 flex-col gap-3 p-4 lg:min-h-0">
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <div className="flex items-center gap-2">
            <Badge tone="success">
              {current.device.code} · {current.shift.number}
            </Badge>
            <span className="text-stone-500">{current.device.branchName}</span>
            <InvoiceNumberBox next={nextNumber.data?.number ?? '…'} editing={editing?.invoice.number ?? null} canEdit={can('sales.invoice.edit')} onOpen={openNumber} />
          </div>
          <div className="flex items-center gap-2">
            <span className="hidden text-xs text-stone-400 xl:inline">{t('pos.shortcuts')}</span>
            <Button variant="outline" size="sm" asChild>
              <Link to="/shifts">{t('pos.closeShift')}</Link>
            </Button>
          </div>
        </div>
        {editing && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gold bg-gold/10 px-3 py-2 text-sm" role="status">
            <span>
              <strong>{t('pos.editingInvoice', { number: editing.invoice.number })}</strong>
              <span className="text-stone-600"> · {t('pos.issuedAt', { date: formatDateTime(editing.invoice.postedAt, locale) })}</span>
              {editing.invoice.returns.length > 0 && <span className="block text-red-700">{t('pos.editHasReturns')}</span>}
            </span>
            <Button variant="outline" size="sm" onClick={reset}>
              <X />
              {t('pos.cancelEdit')}
            </Button>
          </div>
        )}
        <div className="grid gap-2 sm:grid-cols-[2fr_3fr]">
          <ProductPicker inputId="pos-scan" mode="code" autoFocus large onPick={add} placeholder={t('pos.scanCode')} />
          <ProductPicker inputId="pos-name" mode="name" large onPick={add} placeholder={t('pos.searchName')} />
        </div>
        <div className="min-h-40 flex-1 overflow-auto rounded-xl border border-stone-200 bg-surface">
          {lines.length === 0 ? (
            <p className="grid h-full place-items-center p-10 text-stone-400">{t('pos.empty')}</p>
          ) : (
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-surface">
                <tr className="border-b border-stone-200 text-stone-500">
                  <th className="p-2 text-start font-medium">{t('pos.item')}</th>
                  <th className="p-2 text-start font-medium">{t('pos.price')}</th>
                  <th className="p-2 text-center font-medium">{t('pos.qty')}</th>
                  <th className={cn('p-2 text-start font-medium', editing ? 'w-32' : 'w-20')}>{t(editing ? 'pos.lineDiscount' : 'pos.discount')}</th>
                  <th className="p-2 text-start font-medium">{t('pos.total')}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {lines.map((l, n) => {
                  const net = calc?.lines[n]?.netTotal;
                  const over = l.available !== null && l.quantity > l.available;
                  return (
                    <tr key={l.key} className="border-b border-stone-100">
                      <td className="p-2">
                        <div className="font-medium">{l.name}</div>
                        <div className={cn('text-xs', over ? 'text-red-700' : 'text-stone-400')}>
                          <span className="tabular">{l.code}</span>
                          {l.available !== null && ` · ${t('pos.available', { count: l.available })}`}
                        </div>
                      </td>
                      <td className="p-2 tabular">
                        {editing ? (
                          <Input dir="ltr" inputMode="decimal" aria-label={t('pos.price')} className="h-9 w-20" value={l.unitPrice} onChange={(e) => upd(l, { unitPrice: e.target.value })} />
                        ) : (
                          formatMoney(l.unitPrice, locale)
                        )}
                      </td>
                      <td className="p-2">
                        <div className="flex items-center justify-center gap-1">
                          <Button variant="outline" size="icon" className="size-9" onClick={() => (l.quantity > 1 ? upd(l, { quantity: l.quantity - 1 }) : setLines((ls) => ls.filter((x) => x !== l)))}>
                            <Minus />
                          </Button>
                          <Input
                            dir="ltr"
                            inputMode="numeric"
                            className="h-9 w-14 text-center tabular"
                            value={l.quantity}
                            onChange={(e) => upd(l, { quantity: Math.max(1, Number(e.target.value.replace(/\D/g, '')) || 1) })}
                          />
                          <Button variant="outline" size="icon" className="size-9" onClick={() => upd(l, { quantity: l.quantity + 1 })}>
                            <Plus />
                          </Button>
                        </div>
                      </td>
                      <td className="p-2">
                        <div className="flex gap-1">
                          <Input dir="ltr" inputMode="decimal" className="h-9 min-w-0" value={l.discountPct} placeholder="0" onChange={(e) => upd(l, { discountPct: e.target.value })} />
                          {editing && (
                            <Select aria-label={t('pos.discountType')} className="h-9 w-16 px-1" value={l.discountType ?? 'PERCENT'} onChange={(e) => upd(l, { discountType: e.target.value as 'PERCENT' | 'AMOUNT' })}>
                              <option value="PERCENT">{t('pos.percent')}</option>
                              <option value="AMOUNT">{t('pos.amount')}</option>
                            </Select>
                          )}
                        </div>
                      </td>
                      <td className="p-2 font-semibold tabular">{net ? formatMoney(net.toFixed(2), locale) : '—'}</td>
                      <td className="p-2">
                        <Button variant="ghost" size="icon" onClick={() => setLines((ls) => ls.filter((x) => x !== l))}>
                          <Trash2 className="text-red-700" />
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {/* Totals & actions */}
      <aside className="flex min-h-0 flex-col gap-3 border-s border-stone-200 bg-surface p-4">
        {!!(salespeople.data?.length || editing?.invoice.salespersonId) && (
          <label className="flex items-center gap-2 rounded-lg border border-stone-200 p-2 text-sm">
            <IdCard className="size-5 shrink-0 text-gold" aria-hidden />
            <span className="shrink-0 text-xs text-stone-500">{t('pos.salesperson')}</span>
            <Select aria-label={t('pos.salesperson')} className="h-8 min-w-0 flex-1" value={salespersonId} onChange={(e) => setSalespersonId(e.target.value)}>
              <option value="">{t(editing ? 'pos.noSalesperson' : 'pos.salespersonAuto')}</option>
              {editing?.invoice.salespersonId && !salespeople.data?.some((p) => p.id === editing.invoice.salespersonId) && (
                <option value={editing.invoice.salespersonId}>{editing.invoice.salespersonName}</option>
              )}
              {salespeople.data?.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </label>
        )}
        <button
          onClick={() => setDialog('customer')}
          className="flex items-center gap-3 rounded-lg border border-stone-200 p-3 text-start hover:bg-tint/30"
        >
          <UserRound className="size-5 text-gold" />
          <div className="min-w-0 flex-1">
            <p className="text-xs text-stone-500">{t('pos.customer')}</p>
            <p className="truncate font-medium">{customer ? `${customer.name || '—'}${customer.phone ? ` · ${customer.phone}` : ''}` : t('pos.walkIn')}</p>
          </div>
          {customer && (
            <span
              role="button"
              onClick={(e) => {
                e.stopPropagation();
                setCustomer(null);
              }}
            >
              <X className="size-4" />
            </span>
          )}
        </button>

        <div className="grid gap-2 text-sm">
          <div className="flex justify-between">
            <span className="text-stone-500">
              {t('pos.subtotal')} ({t('pos.items', { count: units })})
            </span>
            <span className="tabular">{formatMoney(calc?.subtotal.toFixed(2) ?? 0, locale)}</span>
          </div>
          {calc && !calc.lineDiscountTotal.isZero() && (
            <div className="flex justify-between">
              <span className="text-stone-500">{t('pos.lineDiscounts')}</span>
              <span className="tabular">− {formatMoney(calc.lineDiscountTotal.toFixed(2), locale)}</span>
            </div>
          )}
          <div className="flex items-center justify-between gap-2">
            <span className="text-stone-500">{t('pos.invoiceDiscount')}</span>
            <div className="flex gap-1">
              <Select className="h-8 w-20" value={invDisc.type} onChange={(e) => setInvDisc({ ...invDisc, type: e.target.value as 'PERCENT' | 'AMOUNT' })}>
                <option value="AMOUNT">{t('pos.amount')}</option>
                <option value="PERCENT">{t('pos.percent')}</option>
              </Select>
              <Input dir="ltr" inputMode="decimal" className="h-8 w-24" value={invDisc.value} placeholder="0" onChange={(e) => setInvDisc({ ...invDisc, value: e.target.value })} />
            </div>
          </div>
        </div>

        {!editing && <VoucherPanel customer={customer} active={voucher} onActivate={setVoucher} total={calc ? Number(calc.grandTotal.toFixed(2)) : 0} />}

        <div className="rounded-xl bg-olive p-4 text-beige dark:bg-gold dark:text-page">
          <p className="text-sm opacity-80">{voucherUsed > 0 || credit > 0 ? t('vouchers.toPay') : t('pos.net')}</p>
          <p className="text-4xl font-bold tabular">{formatMoney(toPay, locale)}</p>
          {voucherUsed > 0 && (
            <p className="text-xs opacity-80">
              {t('pos.net')} {formatMoney(calc?.grandTotal.toFixed(2) ?? 0, locale)} − {t('vouchers.voucher')} {formatMoney(voucherUsed, locale)}
            </p>
          )}
        </div>

        <div className="mt-auto grid gap-2">
          <Button size="lg" className="h-14 text-lg" disabled={!lines.length || !calc} onClick={() => setDialog('pay')}>
            <Banknote />
            {t(editing ? 'pos.saveEdit' : 'pos.pay')}
          </Button>
          <div className="grid grid-cols-3 gap-2">
            <Button variant="outline" disabled={!lines.length || hold.isPending || !!editing} onClick={() => hold.mutate()}>
              <PauseCircle />
              {t('pos.hold')}
            </Button>
            <Button variant="outline" disabled={!!editing} onClick={() => setDialog('held')}>
              {t('pos.held')}
            </Button>
            <Button variant="outline" disabled={!lines.length} onClick={() => setDialog('clear')}>
              <RotateCcw />
            </Button>
          </div>
        </div>
      </aside>

      {dialog === 'pay' && calc && editing && (
        <PayDialog
          total={toPay.toFixed(2)}
          voucher={voucher ? { code: voucher.code, used: voucherUsed, forfeited: Math.max(0, Number(voucher.amount) - voucherUsed) } : null}
          editing={editing}
          build={(payments, _token, extra) => ({
            editCount: editing.invoice.editCount,
            lines: lines.map((l) => ({ itemId: l.itemId ?? null, variantId: l.variantId, quantity: l.quantity, unitPrice: l.unitPrice, discount: lineDiscount(l) })),
            invoiceDiscount: invDisc.value ? invDisc : null,
            customer: customer ? { id: customer.id ?? null, name: customer.name || null, phone: customer.phone || null } : null,
            salespersonId: salespersonId || null,
            payments,
            ...extra,
          })}
          idempotencyKey={idemKey.current}
          onClose={() => setDialog(null)}
          onSold={(inv) => {
            setDialog(null);
            setSold(inv);
            for (const k of ['pos-current', 'invoice', 'invoices', 'products', 'product', 'vouchers']) void qc.invalidateQueries({ queryKey: [k] });
          }}
        />
      )}
      {dialog === 'pay' && calc && !editing && (
        <PayDialog
          total={toPay.toFixed(2)}
          voucher={voucher ? { code: voucher.code, used: voucherUsed, forfeited: Math.max(0, Number(voucher.amount) - voucherUsed) } : null}
          build={(payments, approvalToken) => ({
            lines: lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity, discount: l.discountPct ? { type: 'PERCENT', value: l.discountPct } : null })),
            invoiceDiscount: invDisc.value ? invDisc : null,
            customer: customer ? { id: customer.id ?? null, name: customer.name || null, phone: customer.phone || null } : null,
            ...(salespersonId ? { salespersonId } : {}),
            payments,
            approvalToken,
            voucherCode: voucher?.code ?? null,
            heldInvoiceId: heldId,
          })}
          idempotencyKey={idemKey.current}
          onClose={() => setDialog(null)}
          onSold={(inv) => {
            setDialog(null);
            setSold(inv);
            void qc.invalidateQueries({ queryKey: ['pos-current'] });
            void qc.invalidateQueries({ queryKey: ['held'] });
            void qc.invalidateQueries({ queryKey: ['pos', 'next-number'] });
          }}
        />
      )}
      {dialog === 'held' && (
        <HeldDialog
          onClose={() => setDialog(null)}
          onResume={(h) => {
            setLines(
              h.items.map((i) => ({ key: crypto.randomUUID(), variantId: i.variantId, name: i.nameSnapshot, code: 0, unitPrice: i.unitPrice, available: null, quantity: i.quantity, discountPct: '' })),
            );
            setCustomer(h.customerName || h.customerPhone ? { id: h.customerId ?? undefined, name: h.customerName ?? '', phone: h.customerPhone ? `0${h.customerPhone.slice(2)}` : '' } : null);
            setInvDisc(h.invoiceDiscountType ? { type: h.invoiceDiscountType as 'PERCENT' | 'AMOUNT', value: h.invoiceDiscountValue ?? '' } : { type: 'AMOUNT', value: '' });
            setHeldId(h.id);
            idemKey.current = newKey();
            setDialog(null);
          }}
        />
      )}
      {dialog === 'customer' && <CustomerDialog value={customer} onClose={() => setDialog(null)} onChange={(c) => (setCustomer(c), setDialog(null))} />}
      <ConfirmDialog
        open={dialog === 'clear'}
        onOpenChange={(o) => !o && setDialog(null)}
        title={t(editing ? 'pos.cancelEdit' : 'pos.clear')}
        description={t(editing ? 'pos.cancelEditConfirm' : 'pos.clearConfirm')}
        confirmLabel={t('common.yes')}
        cancelLabel={t('common.no')}
        destructive
        onConfirm={() => {
          reset();
          setDialog(null);
        }}
      />
      {sold && (
        <SoldDialog
          invoice={sold}
          edited={!!editing}
          onNew={() => {
            setSold(null);
            reset();
          }}
        />
      )}
    </div>
  );
}

/**
 * The invoice-number box, as in the old system: shows the number the next invoice will get. An admin can type the
 * number of an issued invoice and press Enter to open it for editing. It only searches; it never changes a number.
 */
function InvoiceNumberBox({ next, editing, canEdit, onOpen }: { next: string; editing: string | null; canEdit: boolean; onOpen: (number: string) => void }) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  useEffect(() => setText(''), [editing]);
  return (
    <label className="inline-flex items-center gap-1.5 rounded-md border border-stone-300 bg-tint/30 px-2 py-0.5" title={t(canEdit ? 'pos.invoiceNoEditHint' : 'pos.invoiceNoHint')}>
      <span className="text-xs text-stone-500">{t('pos.invoiceNo')}</span>
      {canEdit ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (text.trim()) onOpen(text.trim());
            setText('');
          }}
        >
          <input
            dir="ltr"
            data-testid="pos-next-number"
            aria-label={t('pos.invoiceNo')}
            autoComplete="off"
            className="w-32 bg-transparent font-semibold tabular outline-none placeholder:text-current placeholder:opacity-100"
            placeholder={editing ?? next}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </form>
      ) : (
        <span className="font-semibold tabular" dir="ltr" data-testid="pos-next-number">
          {next}
        </span>
      )}
    </label>
  );
}

function PayDialog({
  total,
  voucher,
  editing,
  build,
  idempotencyKey,
  onClose,
  onSold,
}: {
  total: string;
  voucher: { code: string; used: number; forfeited: number } | null;
  /** Set when saving an edit: the rows start from how the invoice was paid. */
  editing?: InvoiceForEdit;
  build: (payments: { methodId: string; amount: string; reference?: string | null }[], approvalToken: string | null, extra: { cashAccountId?: string | null; reason?: string | null }) => object;
  idempotencyKey: string;
  onClose: () => void;
  onSold: (inv: Invoice) => void;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const methods = usePaymentMethods();
  const cashId = methods.data?.find((m) => m.kind === 'CASH')?.id;
  const [rows, setRows] = useState<{ methodId: string; amount: string; reference: string }[]>(() => {
    const paid = (editing?.invoice.payments ?? []).map((p) => ({ methodId: p.method.id, amount: p.amount, reference: p.reference ?? '' }));
    // Paid one way: the new total is simply paid the same way.
    return paid.length === 1 ? [{ ...paid[0]!, amount: total }] : paid;
  });
  const [cashAccountId, setCashAccountId] = useState(editing?.cashAccountId ?? '');
  const [reason, setReason] = useState('');
  const [approval, setApproval] = useState<{ reason: string } | null>(null);
  const [token, setToken] = useState<string | null>(null);
  useEffect(() => {
    if (cashId && rows.length === 0) setRows([{ methodId: cashId, amount: total, reference: '' }]);
  }, [cashId, rows.length, total]);

  const paid = rows.reduce((a, r) => a + Number(r.amount || 0), 0);
  const due = Number(total);
  const remaining = Math.max(0, due - paid);
  const change = Math.max(0, paid - due);
  const sell = useMutation({
    mutationFn: (approvalToken: string | null) =>
      api.post<Invoice>(editing ? `/invoices/${editing.invoice.id}/edit` : '/pos/invoices', build(rows.filter((r) => Number(r.amount) > 0).map((r) => ({ methodId: r.methodId, amount: r.amount, reference: r.reference || null })), approvalToken, { cashAccountId: cashAccountId || null, reason: reason || null }), {
        'Idempotency-Key': idempotencyKey,
      }),
    onSuccess: (inv) => {
      toast.success(t(editing ? 'pos.edited' : 'pos.sold', { number: inv.number }));
      onSold(inv);
    },
    onError: (e) => {
      if (e instanceof ApiError && e.code === 'DISCOUNT_APPROVAL_REQUIRED') setApproval({ reason: e.message });
      else errorToast(e, t('common.error'));
    },
  });
  // Editing: what the customer still pays or gets back, compared with what they paid on the issued invoice.
  const already = editing ? editing.invoice.payments.reduce((a, p) => a + Number(p.amount), 0) : 0;
  const difference = editing ? Math.round((due - already) * 100) / 100 : 0;
  const methodName = (m?: PaymentMethod) => (m ? (locale === 'en' ? m.nameEn : m.nameAr) : '');

  return (
    <Dialog open onOpenChange={(o) => !o && !sell.isPending && onClose()}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{editing ? t('pos.saveEditTitle', { number: editing.invoice.number }) : t('pos.payTitle', { total: formatMoney(total, locale) })}</DialogTitle>
          {editing && (
            <DialogDescription>
              {t('pos.editTotals', { before: formatMoney(already, locale), after: formatMoney(due, locale) })}
              {difference !== 0 && (
                <strong className={cn('block', difference < 0 ? 'text-red-700' : 'text-sage')}>{t(difference < 0 ? 'pos.giveBack' : 'pos.collectMore', { amount: formatMoney(Math.abs(difference), locale) })}</strong>
              )}
            </DialogDescription>
          )}
          {voucher && (
            <DialogDescription>
              {t('vouchers.payNote', { code: voucher.code, amount: formatMoney(voucher.used, locale) })}
              {voucher.forfeited > 0 && <span className="block text-red-700">{t('vouchers.forfeitWarning', { amount: formatMoney(voucher.forfeited, locale) })}</span>}
            </DialogDescription>
          )}
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (remaining === 0) sell.mutate(token);
          }}
        >
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {methods.data?.map((m) => (
              <Button
                key={m.id}
                type="button"
                variant="outline"
                className="h-14 flex-col gap-1"
                onClick={() => setRows((rs) => [...rs, { methodId: m.id, amount: remaining ? remaining.toFixed(2) : '', reference: '' }])}
              >
                {methodIcon(m.kind)}
                <span className="text-xs">{methodName(m)}</span>
              </Button>
            ))}
          </div>
          <div className="grid gap-2">
            {rows.map((r, n) => {
              const m = methods.data?.find((x) => x.id === r.methodId);
              return (
                <div key={n} className="grid grid-cols-[1fr_1.2fr_1.2fr_auto] items-center gap-2">
                  <span className="flex items-center gap-2 text-sm [&_svg]:size-4">
                    {methodIcon(m?.kind ?? '')}
                    {methodName(m)}
                  </span>
                  <Input
                    dir="ltr"
                    inputMode="decimal"
                    autoFocus={n === rows.length - 1}
                    className="h-11 text-lg tabular"
                    value={r.amount}
                    onChange={(e) => setRows((rs) => rs.map((x, j) => (j === n ? { ...x, amount: e.target.value } : x)))}
                  />
                  {m?.kind === 'CARD' ? (
                    <span />
                  ) : m?.kind !== 'CASH' ? (
                    <Input dir="ltr" placeholder={t('pos.reference')} value={r.reference} onChange={(e) => setRows((rs) => rs.map((x, j) => (j === n ? { ...x, reference: e.target.value } : x)))} />
                  ) : (
                    <div className="flex gap-1">
                      {[50, 100, 200, 500].map((v) => (
                        <Button key={v} type="button" size="sm" variant="secondary" className="px-2 tabular" onClick={() => setRows((rs) => rs.map((x, j) => (j === n ? { ...x, amount: String(Math.ceil(due / v) * v) } : x)))}>
                          {v}
                        </Button>
                      ))}
                    </div>
                  )}
                  <Button type="button" variant="ghost" size="icon" onClick={() => setRows((rs) => rs.filter((_, j) => j !== n))}>
                    <X />
                  </Button>
                </div>
              );
            })}
          </div>
          {editing && (
            <div className="grid gap-3 sm:grid-cols-2">
              {rows.some((r) => r.methodId === cashId) && (
                <Field label={t('pos.cashBox')}>
                  <Select value={cashAccountId} onChange={(e) => setCashAccountId(e.target.value)}>
                    {editing.cashBoxes.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </Select>
                </Field>
              )}
              <Field label={t('pos.editReason')}>
                <Input value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} />
              </Field>
            </div>
          )}
          <div className="grid grid-cols-3 gap-2 text-center">
            {[
              [t('pos.paid'), paid, ''],
              [t('pos.remaining'), remaining, remaining > 0 ? 'text-red-700' : ''],
              [t('pos.change'), change, change > 0 ? 'text-sage' : ''],
            ].map(([k, v, cls]) => (
              <div key={k as string} className="rounded-lg bg-tint/30 p-3">
                <p className="text-xs text-stone-500">{k}</p>
                <p className={cn('text-xl font-bold tabular', cls as string)}>{formatMoney(v as number, locale)}</p>
              </div>
            ))}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={sell.isPending}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" size="lg" disabled={remaining > 0 || sell.isPending}>
              {t(editing ? 'pos.confirmEdit' : 'pos.confirm')}
            </Button>
          </DialogFooter>
        </form>
        {approval && (
          <ApprovalDialog
            permission="sales.discount.override"
            reason={approval.reason}
            onClose={() => setApproval(null)}
            onApproved={(tok) => {
              setToken(tok);
              sell.mutate(tok);
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function SoldDialog({ invoice, edited, onNew }: { invoice: Invoice; edited: boolean; onNew: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const settings = useReceiptSettings();
  const rules = usePosRules();
  const print = async () => {
    await api.post(`/invoices/${invoice.id}/printed`).catch(() => undefined);
    void printWhenReady();
  };
  // POS settings: print by itself once the receipt is on screen.
  const autoPrinted = useRef(false);
  useEffect(() => {
    if (!autoPrinted.current && rules.data?.autoPrintReceipt && settings.data) {
      autoPrinted.current = true;
      const timer = setTimeout(() => void print(), 150);
      return () => clearTimeout(timer);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rules.data, settings.data]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        onNew();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onNew]);
  return (
    <Dialog open onOpenChange={(o) => !o && onNew()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t(edited ? 'pos.edited' : 'pos.sold', { number: invoice.number })}</DialogTitle>
          {Number(invoice.changeDue) > 0 && (
            <DialogDescription className="text-2xl font-bold text-sage">
              {t('pos.change')}: {formatMoney(invoice.changeDue, locale)}
            </DialogDescription>
          )}
        </DialogHeader>
        {settings.data && (
          <>
            <div className="max-h-[50vh] overflow-y-auto rounded-lg bg-stone-200 p-3">
              <div className="mx-auto w-fit shadow">
                <ReceiptView invoice={invoice} settings={settings.data} />
              </div>
            </div>
            <ReceiptPrintArea invoice={invoice} settings={settings.data} />
          </>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => void print()}>
            <Printer />
            {t('pos.print')}
          </Button>
          <Button autoFocus onClick={onNew}>
            {t('pos.newSale')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface Held {
  id: string;
  heldAt: string;
  heldLabel: string | null;
  grandTotal: string;
  customerId: string | null;
  customerName: string | null;
  customerPhone: string | null;
  invoiceDiscountType: string | null;
  invoiceDiscountValue: string | null;
  device: { code: string } | null;
  items: { variantId: string; quantity: number; nameSnapshot: string; unitPrice: string }[];
}

function HeldDialog({ onClose, onResume }: { onClose: () => void; onResume: (h: Held) => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const qc = useQueryClient();
  const held = useQuery({ queryKey: ['held'], queryFn: ({ signal }) => api.get<Held[]>('/pos/held', signal) });
  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/pos/held/${id}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['held'] }),
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t('pos.heldTitle')}</DialogTitle>
        </DialogHeader>
        <div className="grid max-h-[60vh] gap-2 overflow-y-auto">
          {held.data?.map((h) => (
            <div key={h.id} className="flex items-center justify-between gap-3 rounded-lg border border-stone-200 p-3">
              <div className="min-w-0">
                <p className="font-medium">{h.heldLabel || h.items.map((i) => i.nameSnapshot).join('، ')}</p>
                <p className="text-xs text-stone-500">
                  {formatDateTime(h.heldAt, locale)} · {h.device?.code} · {t('pos.items', { count: h.items.reduce<number>((a, i) => a + i.quantity, 0) })}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span className="font-semibold tabular">{formatMoney(h.grandTotal, locale)}</span>
                <Button size="sm" onClick={() => onResume(h)}>
                  {t('pos.resume')}
                </Button>
                <Button size="icon" variant="ghost" onClick={() => remove.mutate(h.id)}>
                  <Trash2 className="text-red-700" />
                </Button>
              </div>
            </div>
          ))}
          {held.data?.length === 0 && <p className="p-6 text-center text-sm text-stone-500">{t('common.none')}</p>}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function CustomerDialog({ value, onClose, onChange }: { value: CustomerRef | null; onClose: () => void; onChange: (c: CustomerRef | null) => void }) {
  const { t } = useTranslation();
  const [q, setQ] = useState('');
  const [name, setName] = useState(value?.name ?? '');
  const [phone, setPhone] = useState(value?.phone ?? '');
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    const h = setTimeout(() => setDebounced(q.trim()), 250);
    return () => clearTimeout(h);
  }, [q]);
  const found = useQuery({
    queryKey: ['customer-search', debounced],
    queryFn: ({ signal }) => api.get<{ id: string; code: number; name: string; phone: string | null }[]>(`/customers/search?q=${encodeURIComponent(debounced)}`, signal),
    enabled: debounced.length >= 2,
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('pos.customer')}</DialogTitle>
        </DialogHeader>
        <Input autoFocus placeholder={t('pos.findCustomer')} value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="grid gap-1">
          {found.data?.map((c) => (
            <button key={c.id} className="flex justify-between rounded-md px-3 py-2 text-start text-sm hover:bg-tint/40" onClick={() => onChange({ id: c.id, name: c.name, phone: c.phone ? `0${c.phone.slice(2)}` : '' })}>
              <span>
                <span className="me-2 text-xs text-stone-500 tabular">{c.code}</span>
                {c.name}
              </span>
              <span dir="ltr" className="text-stone-500 tabular">{c.phone ? `0${c.phone.slice(2)}` : ''}</span>
            </button>
          ))}
        </div>
        <form
          className="grid gap-3 border-t border-stone-200 pt-3 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            onChange(name || phone ? { name, phone } : null);
          }}
        >
          <Field label={t('pos.customerName')}>
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label={t('pos.customerPhone')}>
            <Input dir="ltr" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />
          </Field>
          <DialogFooter className="sm:col-span-2">
            <Button type="button" variant="outline" onClick={() => onChange(null)}>
              {t('pos.walkIn')}
            </Button>
            <Button type="submit">{t('common.save')}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The customer's purchase vouchers at the till (owner's rule): shown as soon as the customer is known, applied only
 * when the cashier presses "activate". A code can also be typed or scanned for a voucher of another person.
 */
function VoucherPanel({
  customer,
  active,
  onActivate,
  total,
}: {
  customer: CustomerRef | null;
  active: { code: string; amount: string } | null;
  onActivate: (v: { code: string; amount: string } | null) => void;
  total: number;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const [typing, setTyping] = useState(false);
  const [code, setCode] = useState('');
  const qs = new URLSearchParams();
  if (customer?.id) qs.set('customerId', customer.id);
  if (customer?.phone) qs.set('phone', customer.phone);
  const available = useQuery({
    queryKey: ['vouchers', 'available', qs.toString()],
    queryFn: ({ signal }) => api.get<PurchaseVoucher[]>(`/vouchers/available?${qs}`, signal),
    enabled: qs.size > 0,
  });
  const lookup = useMutation({
    mutationFn: (c: string) => api.get<PurchaseVoucher & { usable: boolean }>(`/vouchers/code/${encodeURIComponent(c.trim())}`),
    onSuccess: (v) => {
      if (!v.usable) return void toast.error(t(`vouchers.notUsable_${v.status}`, { code: v.code }));
      onActivate({ code: v.code, amount: v.amount });
      setTyping(false);
      setCode('');
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  const list = (available.data ?? []).filter((v) => v.code !== active?.code);

  if (active) {
    const forfeited = Math.max(0, Number(active.amount) - total);
    return (
      <div className="grid gap-1 rounded-lg border border-gold bg-gold/10 p-2.5 text-sm">
        <div className="flex items-center gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-full bg-gold text-white">
            <Ticket className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium text-gold">{t('vouchers.active')}</p>
            <p className="text-base font-bold tabular">− {formatMoney(Math.min(Number(active.amount), total || Number(active.amount)), locale)}</p>
            <p dir="ltr" className="text-end font-mono text-xs text-stone-500">{active.code}</p>
          </div>
          <Button size="sm" variant="ghost" className="text-red-700" onClick={() => onActivate(null)}>
            <X />
            {t('vouchers.deactivate')}
          </Button>
        </div>
        {forfeited > 0 && total > 0 && <p className="text-xs text-red-700">{t('vouchers.forfeitWarning', { amount: formatMoney(forfeited, locale) })}</p>}
      </div>
    );
  }
  return (
    <div className="grid gap-1 text-sm">
      {list.map((v) => (
        <div key={v.id} className="flex items-center gap-3 rounded-lg border border-dashed border-gold bg-gold/5 p-2.5">
          <span className="grid size-9 shrink-0 place-items-center rounded-full bg-gold/15 text-gold">
            <Ticket className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-xs text-stone-500">{t('vouchers.customerHas')}</p>
            <p className="text-base font-bold tabular">{formatMoney(v.amount, locale)}</p>
            <p className="truncate text-xs text-stone-500">
              <span dir="ltr" className="font-mono">{v.code}</span> · {t('vouchers.until', { date: formatDate(v.expiresAt, locale) })}
            </p>
          </div>
          <Button size="sm" onClick={() => onActivate({ code: v.code, amount: v.amount })}>
            {t('vouchers.activate')}
          </Button>
        </div>
      ))}
      {typing ? (
        <form
          className="flex gap-1"
          onSubmit={(e) => {
            e.preventDefault();
            if (code.trim().length >= 4) lookup.mutate(code);
          }}
        >
          <Input autoFocus dir="ltr" className="h-8 font-mono uppercase" placeholder="SV-XXXX-XXXX" value={code} onChange={(e) => setCode(e.target.value)} />
          <Button size="sm" type="submit" disabled={lookup.isPending || code.trim().length < 4}>
            {t('vouchers.activate')}
          </Button>
          <Button size="sm" type="button" variant="ghost" onClick={() => setTyping(false)}>
            <X />
          </Button>
        </form>
      ) : (
        <button type="button" className="flex items-center gap-1 self-start text-xs text-gold hover:underline" onClick={() => setTyping(true)}>
          <Ticket className="size-3.5" />
          {t('vouchers.enterCode')}
        </button>
      )}
    </div>
  );
}
