import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Paperclip, Plus, Tags, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast, useAuth } from '@/auth/auth';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, Checkbox, Field, Input, Select, Table, Td, Th, Tr } from '@/components/ui/primitives';
import type { Locale } from '@/i18n';
import { fileUrl, formatDate, formatMoney } from '@/lib/format';

type Approval = 'PENDING' | 'APPROVED' | 'REJECTED';
interface Category {
  id: string;
  nameAr: string;
  nameEn: string | null;
  status: 'ACTIVE' | 'INACTIVE';
  ledgerAccount: { code: string } | null;
}
interface Expense {
  id: string;
  number: string;
  expenseDate: string;
  amount: string;
  description: string;
  approval: Approval;
  rejectReason: string | null;
  attachmentPath: string | null;
  createdById: string;
  createdByName: string | null;
  category: { nameAr: string; nameEn: string | null };
  account: { name: string };
  employee: { id: string; code: number | string; name: string } | null;
}
interface ExpensePage {
  total: number;
  totals: { approved: string; pending: string; rejected: string };
  items: Expense[];
}
interface CashAccount {
  id: string;
  name: string;
  isDefault: boolean;
  balance?: string | null;
}

const tone: Record<Approval, 'warning' | 'success' | 'danger'> = { PENDING: 'warning', APPROVED: 'success', REJECTED: 'danger' };
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });

const useCategories = () => useQuery({ queryKey: ['expense-categories'], queryFn: ({ signal }) => api.get<Category[]>('/expense-categories', signal) });

export function ExpensesPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const { can, me } = useAuth();
  const qc = useQueryClient();
  const canApprove = can('finance.expenses.approve');
  const categories = useCategories();
  const [f, setF] = useState({ approval: '', categoryId: '', from: '', to: '', q: '' });
  const [creating, setCreating] = useState(false);
  const [rejecting, setRejecting] = useState<Expense | null>(null);
  const [managingCats, setManagingCats] = useState(false);
  const params = new URLSearchParams(Object.entries({ ...f, pageSize: '200' }).filter(([, v]) => v) as [string, string][]);
  const list = useQuery({ queryKey: ['expenses', f], queryFn: ({ signal }) => api.get<ExpensePage>(`/expenses?${params}`, signal) });
  const refresh = () => {
    for (const k of ['expenses', 'treasury-accounts', 'financial-accounts']) void qc.invalidateQueries({ queryKey: [k] });
  };
  const approve = useMutation({
    mutationFn: (id: string) => api.post(`/expenses/${id}/approve`),
    onSuccess: () => {
      toast.success(t('expenses.approved_ok'));
      refresh();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  const catName = (c: { nameAr: string; nameEn: string | null }) => (locale === 'en' && c.nameEn ? c.nameEn : c.nameAr);

  return (
    <div className="mx-auto grid max-w-7xl gap-4">
      <PageHeader
        title={t('expenses.title')}
        subtitle={t('expenses.subtitle')}
        actions={
          <div className="flex gap-2">
            {canApprove && (
              <Button variant="outline" onClick={() => setManagingCats(true)}>
                <Tags />
                {t('expenses.categories')}
              </Button>
            )}
            <Button onClick={() => setCreating(true)}>
              <Plus />
              {t('expenses.new')}
            </Button>
          </div>
        }
      />
      <div className="grid gap-3 sm:grid-cols-2">
        <Card>
          <CardContent className="flex items-center justify-between pt-5">
            <span className="text-stone-500">{t('expenses.totalApproved')}</span>
            <span className="text-xl font-bold tabular">{formatMoney(list.data?.totals.approved ?? 0, locale)}</span>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="flex items-center justify-between pt-5">
            <span className="text-stone-500">{t('expenses.totalPending')}</span>
            <span className="text-xl font-bold tabular text-amber-700">{formatMoney(list.data?.totals.pending ?? 0, locale)}</span>
          </CardContent>
        </Card>
      </div>
      <Card>
        <div className="flex flex-wrap items-end gap-3 border-b border-stone-200 p-3">
          <Input className="w-56" placeholder={t('common.search')} value={f.q} onChange={(e) => setF({ ...f, q: e.target.value })} />
          <Select className="w-44" value={f.approval} onChange={(e) => setF({ ...f, approval: e.target.value })}>
            <option value="">{t('expenses.allStatuses')}</option>
            {(['PENDING', 'APPROVED', 'REJECTED'] as const).map((s) => (
              <option key={s} value={s}>
                {t(`expenses.${s}`)}
              </option>
            ))}
          </Select>
          <Select className="w-48" value={f.categoryId} onChange={(e) => setF({ ...f, categoryId: e.target.value })}>
            <option value="">{t('expenses.allCategories')}</option>
            {categories.data?.map((c) => (
              <option key={c.id} value={c.id}>
                {catName(c)}
              </option>
            ))}
          </Select>
          <Input type="date" dir="ltr" className="w-40" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} title={t('ledger.from')} />
          <Input type="date" dir="ltr" className="w-40" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} title={t('ledger.to')} />
        </div>
        <Table>
          <thead>
            <Tr className="hover:bg-transparent">
              <Th>#</Th>
              <Th>{t('expenses.date')}</Th>
              <Th>{t('expenses.category')}</Th>
              <Th>{t('expenses.description')}</Th>
              <Th>{t('expenses.account')}</Th>
              <Th>{t('expenses.amount')}</Th>
              <Th>{t('expenses.status')}</Th>
              <Th>{t('expenses.createdBy')}</Th>
              <Th />
            </Tr>
          </thead>
          <tbody>
            {list.data?.items.map((e) => (
              <Tr key={e.id}>
                <Td dir="ltr" className="whitespace-nowrap text-start font-medium tabular">{e.number}</Td>
                <Td className="whitespace-nowrap tabular">{formatDate(e.expenseDate, locale)}</Td>
                <Td>{catName(e.category)}</Td>
                <Td className="max-w-64">
                  <div className="truncate" title={e.description}>
                    {e.description}
                  </div>
                  {e.employee && <div className="text-xs text-stone-500">{t('expenses.employee')}: {e.employee.name}</div>}
                  {e.rejectReason && <div className="text-xs text-red-700">{e.rejectReason}</div>}
                </Td>
                <Td>{e.account.name}</Td>
                <Td className="font-semibold tabular">{formatMoney(e.amount, locale)}</Td>
                <Td>
                  <Badge tone={tone[e.approval]}>{t(`expenses.${e.approval}`)}</Badge>
                </Td>
                <Td>{e.createdByName}</Td>
                <Td>
                  <div className="flex justify-end gap-1">
                    {e.attachmentPath ? (
                      <Button size="sm" variant="ghost" asChild>
                        <a href={fileUrl(e.attachmentPath)!} target="_blank" rel="noreferrer">
                          <Paperclip />
                          {t('expenses.view')}
                        </a>
                      </Button>
                    ) : (
                      (canApprove || e.createdById === me?.user.id) && e.approval !== 'REJECTED' && <AttachButton id={e.id} onDone={refresh} />
                    )}
                    {canApprove && e.approval === 'PENDING' && (
                      <>
                        <Button size="sm" disabled={approve.isPending} onClick={() => approve.mutate(e.id)}>
                          <Check />
                          {t('expenses.approve')}
                        </Button>
                        <Button size="sm" variant="ghost" title={t('expenses.reject')} onClick={() => setRejecting(e)}>
                          <X className="text-red-700" />
                        </Button>
                      </>
                    )}
                  </div>
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
        {list.data?.items.length === 0 && <p className="p-6 text-center text-sm text-stone-500">{t('common.none')}</p>}
      </Card>
      {creating && <ExpenseDialog categories={(categories.data ?? []).filter((c) => c.status === 'ACTIVE')} canApprove={canApprove} onClose={() => setCreating(false)} onSaved={refresh} />}
      {rejecting && <RejectDialog expense={rejecting} onClose={() => setRejecting(null)} onDone={refresh} />}
      {managingCats && <CategoriesDialog categories={categories.data ?? []} onClose={() => setManagingCats(false)} />}
    </div>
  );
}

function AttachButton({ id, onDone }: { id: string; onDone: () => void }) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const upload = async (file: File) => {
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const csrf = decodeURIComponent(document.cookie.split('; ').find((c) => c.startsWith('csrf='))?.slice(5) ?? '');
      const res = await fetch(`/api/v1/expenses/${id}/attachment`, { method: 'POST', body: fd, credentials: 'include', headers: { 'X-CSRF-Token': csrf } });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        toast.error(body?.error?.message ?? t('common.error'));
      } else {
        toast.success(t('common.saved'));
        onDone();
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <input
        ref={input}
        type="file"
        accept="image/jpeg,image/png,image/webp,application/pdf"
        className="hidden"
        onChange={(ev) => {
          const file = ev.target.files?.[0];
          ev.target.value = '';
          if (file) void upload(file);
        }}
      />
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => input.current?.click()} title={t('expenses.attach')}>
        <Paperclip />
      </Button>
    </>
  );
}

function ExpenseDialog({ categories, canApprove, onClose, onSaved }: { categories: Category[]; canApprove: boolean; onClose: () => void; onSaved: () => void }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const accounts = useQuery({ queryKey: ['financial-accounts'], queryFn: ({ signal }) => api.get<CashAccount[]>('/financial-accounts', signal) });
  const employees = useQuery({ queryKey: ['expense-employees'], queryFn: ({ signal }) => api.get<{ id: string; code: number | string; name: string }[]>('/expenses/employee-options', signal) });
  const [f, setF] = useState({ categoryId: categories[0]?.id ?? '', accountId: '', amount: '', expenseDate: today(), description: '', employeeId: '', approveNow: false });
  const accountId = f.accountId || accounts.data?.[0]?.id || '';
  const [errors, setErrors] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: () => api.post<{ number: string }>('/expenses', { ...f, accountId, employeeId: f.employeeId || null }),
    onSuccess: (r) => {
      toast.success(t('treasury.saved', { number: r.number }));
      onSaved();
      onClose();
    },
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('expenses.new')}</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            setErrors({});
            save.mutate();
          }}
        >
          <Field label={t('expenses.category')} error={errors.categoryId}>
            <Select value={f.categoryId} onChange={(e) => setF({ ...f, categoryId: e.target.value })} required>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {locale === 'en' && c.nameEn ? c.nameEn : c.nameAr}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t('expenses.account')} error={errors.accountId}>
            <Select value={accountId} onChange={(e) => setF({ ...f, accountId: e.target.value })} required>
              {accounts.data?.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                  {a.balance != null ? ` — ${formatMoney(a.balance, locale)}` : ''}
                </option>
              ))}
            </Select>
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label={t('expenses.amount')} error={errors.amount}>
              <Input dir="ltr" inputMode="decimal" autoFocus value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} required />
            </Field>
            <Field label={t('expenses.date')} error={errors.expenseDate}>
              <Input type="date" dir="ltr" value={f.expenseDate} onChange={(e) => setF({ ...f, expenseDate: e.target.value })} required />
            </Field>
          </div>
          <Field label={t('expenses.description')} error={errors.description}>
            <Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} required />
          </Field>
          {(employees.data?.length ?? 0) > 0 && (
            <Field label={t('expenses.employee')} hint={t('expenses.employeeHint')} error={errors.employeeId}>
              <Select value={f.employeeId} onChange={(e) => setF({ ...f, employeeId: e.target.value })}>
                <option value="">{t('expenses.employeeNone')}</option>
                {employees.data!.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.code} — {x.name}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          {canApprove && (
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={f.approveNow} onChange={(e) => setF({ ...f, approveNow: e.target.checked })} />
              {t('expenses.approveNow')}
            </label>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={save.isPending}>
              {t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RejectDialog({ expense, onClose, onDone }: { expense: Expense; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation();
  const [reason, setReason] = useState('');
  const save = useMutation({
    mutationFn: () => api.post(`/expenses/${expense.id}/reject`, { reason }),
    onSuccess: () => {
      toast.success(t('common.saved'));
      onDone();
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>
            {t('expenses.reject')} — {expense.number}
          </DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Field label={t('expenses.rejectReason')}>
            <Input autoFocus value={reason} onChange={(e) => setReason(e.target.value)} required minLength={3} />
          </Field>
          <DialogFooter>
            <Button type="submit" variant="destructive" disabled={save.isPending}>
              {t('expenses.reject')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function CategoriesDialog({ categories, onClose }: { categories: Category[]; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [nameAr, setNameAr] = useState('');
  const done = () => {
    toast.success(t('common.saved'));
    void qc.invalidateQueries({ queryKey: ['expense-categories'] });
  };
  const create = useMutation({
    mutationFn: () => api.post('/expense-categories', { nameAr }),
    onSuccess: () => {
      setNameAr('');
      done();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  const toggle = useMutation({
    mutationFn: (c: Category) => api.patch(`/expense-categories/${c.id}`, { status: c.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE' }),
    onSuccess: done,
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('expenses.categories')}</DialogTitle>
        </DialogHeader>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate();
          }}
        >
          <Input placeholder={t('expenses.newCategory')} value={nameAr} onChange={(e) => setNameAr(e.target.value)} required />
          <Button type="submit" disabled={create.isPending}>
            <Plus />
          </Button>
        </form>
        <div className="max-h-80 overflow-y-auto">
          <Table>
            <tbody>
              {categories.map((c) => (
                <Tr key={c.id} className={c.status !== 'ACTIVE' ? 'opacity-50' : ''}>
                  <Td>{c.nameAr}</Td>
                  <Td className="tabular text-stone-500">{c.ledgerAccount?.code}</Td>
                  <Td className="text-end">
                    <Button size="sm" variant="ghost" onClick={() => toggle.mutate(c)}>
                      {c.status === 'ACTIVE' ? t('treasury.deactivate') : t('treasury.activate')}
                    </Button>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </div>
      </DialogContent>
    </Dialog>
  );
}
