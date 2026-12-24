import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, FlaskConical, Pencil, Plus, QrCode as QrIcon, ReceiptText, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api } from '@/api';
import { errorToast } from '@/auth/auth';
import { PageHeader } from '@/components/Layout';
import { downloadQr, normalizeUrl, QrCode } from '@/components/QrCode';
import { Button } from '@/components/ui/button';
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle, Field, Input } from '@/components/ui/primitives';
import { cn } from '@/lib/utils';
import type { ReceiptSettings } from '@/pos/types';

interface QrLink {
  id: string;
  slug: string;
  name: string;
  targetUrl: string;
  printUrl: string;
  onReceipt: boolean;
}
interface Probe {
  ok: boolean;
  problem: 'PRIVATE' | 'UNREACHABLE' | 'STATUS' | 'WRONG_TARGET' | null;
  status: number | null;
  finalUrl: string;
}

function ProbeNote({ result }: { result: Probe | undefined }) {
  const { t } = useTranslation();
  if (!result) return null;
  return (
    <p role="status" className={cn('text-sm', result.ok ? 'text-sage' : 'text-red-700')}>
      {result.ok ? t('qr.testOk') : t(`qr.problem_${result.problem ?? 'STATUS'}`, { status: result.status ?? '—' })}
      <span dir="ltr" className="block truncate text-xs text-stone-500">
        {result.finalUrl}
      </span>
    </p>
  );
}

/**
 * QR codes (owner's spec): type any address and get its code; change where a code leads at any time; choose the one
 * printed on the receipt; test before relying on it. The printed address is fixed once a public redirect is set.
 */
export function QrPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ['qr-links'], queryFn: ({ signal }) => api.get<{ baseUrl: string; items: QrLink[] }>('/qr-links', signal) });
  const [form, setForm] = useState<QrLink | 'new' | null>(null);
  const [removing, setRemoving] = useState<QrLink | null>(null);
  const refresh = () => {
    for (const k of ['qr-links', 'settings']) void qc.invalidateQueries({ queryKey: [k] });
  };
  const onReceipt = useMutation({
    mutationFn: async (id: string | null) => {
      const { value } = await api.get<{ value: ReceiptSettings }>('/settings/printing.receipt');
      return api.put('/settings/printing.receipt', { value: { ...value, qrLinkId: id } });
    },
    onSuccess: (_r, id) => {
      toast.success(t(id ? 'qr.nowOnReceipt' : 'qr.offReceipt'));
      refresh();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/qr-links/${id}`),
    onSuccess: () => {
      setRemoving(null);
      refresh();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <div className="mx-auto grid max-w-5xl gap-4">
      <PageHeader
        title={t('qr.title')}
        subtitle={t('qr.subtitle')}
        actions={
          <Button onClick={() => setForm('new')}>
            <Plus />
            {t('qr.new')}
          </Button>
        }
      />
      {list.isPending && <p className="text-sm text-stone-500">{t('common.loading')}</p>}
      {list.error && <p className="text-sm text-red-700">{list.error.message}</p>}
      {list.data?.items.length === 0 && (
        <Card>
          <CardContent className="grid justify-items-center gap-2 p-10 text-center text-stone-500">
            <QrIcon className="size-10" />
            {t('qr.empty')}
          </CardContent>
        </Card>
      )}
      <div className="grid gap-4 md:grid-cols-2">
        {list.data?.items.map((l) => (
          <LinkCard key={l.id} link={l} busy={onReceipt.isPending} onEdit={() => setForm(l)} onRemove={() => setRemoving(l)} onReceipt={(on) => onReceipt.mutate(on ? l.id : null)} />
        ))}
      </div>
      {list.data && <RedirectCard key={list.data.baseUrl} baseUrl={list.data.baseUrl} canSet={list.data.items.length > 0} onSaved={refresh} />}
      {form && <LinkDialog link={form === 'new' ? null : form} onClose={() => setForm(null)} onSaved={refresh} />}
      <ConfirmDialog
        open={!!removing}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={t('qr.remove', { name: removing?.name ?? '' })}
        description={t('qr.removeHint')}
        confirmLabel={t('common.yes')}
        cancelLabel={t('common.no')}
        destructive
        onConfirm={() => removing && remove.mutate(removing.id)}
      />
    </div>
  );
}

function LinkCard({ link, busy, onEdit, onRemove, onReceipt }: { link: QrLink; busy: boolean; onEdit: () => void; onRemove: () => void; onReceipt: (on: boolean) => void }) {
  const { t } = useTranslation();
  const test = useMutation({ mutationFn: () => api.post<Probe>(`/qr-links/${link.id}/test`, {}), onError: (e) => errorToast(e, t('common.error')) });
  return (
    <Card>
      <CardContent className="grid gap-3 pt-4">
        <div className="flex gap-4">
          <QrCode text={link.printUrl} label={link.name} className="size-32 shrink-0 rounded border border-stone-200" />
          <div className="min-w-0 flex-1">
            <p className="font-semibold">{link.name}</p>
            {link.onReceipt && <Badge tone="success">{t('qr.onReceipt')}</Badge>}
            <p className="mt-2 text-xs text-stone-500">{t('qr.leadsTo')}</p>
            <p dir="ltr" className="break-all text-end text-sm">
              {link.targetUrl}
            </p>
          </div>
        </div>
        <ProbeNote result={test.data} />
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant={link.onReceipt ? 'outline' : 'default'} disabled={busy} onClick={() => onReceipt(!link.onReceipt)}>
            <ReceiptText />
            {t(link.onReceipt ? 'qr.takeOff' : 'qr.putOn')}
          </Button>
          <Button size="sm" variant="outline" onClick={onEdit}>
            <Pencil />
            {t('qr.edit')}
          </Button>
          <Button size="sm" variant="outline" disabled={test.isPending} onClick={() => test.mutate()}>
            <FlaskConical />
            {t('qr.test')}
          </Button>
          <Button size="sm" variant="outline" onClick={() => downloadQr(link.printUrl, link.name, 'png')}>
            <Download />
            PNG
          </Button>
          <Button size="sm" variant="outline" onClick={() => downloadQr(link.printUrl, link.name, 'svg')}>
            <Download />
            SVG
          </Button>
          {!link.onReceipt && (
            <Button size="icon" variant="ghost" className="size-8" aria-label={t('qr.remove', { name: link.name })} onClick={onRemove}>
              <Trash2 className="text-red-700" />
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function LinkDialog({ link, onClose, onSaved }: { link: QrLink | null; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState(link?.name ?? '');
  const [url, setUrl] = useState(link?.targetUrl ?? '');
  const preview = normalizeUrl(url);
  const test = useMutation({ mutationFn: () => api.post<Probe>('/qr-links/test', { url }), onError: (e) => errorToast(e, t('common.error')) });
  const save = useMutation({
    mutationFn: () => (link ? api.put(`/qr-links/${link.id}`, { name, targetUrl: url }) : api.post('/qr-links', { name, targetUrl: url })),
    onSuccess: () => {
      toast.success(t('common.saved'));
      onSaved();
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t(link ? 'qr.edit' : 'qr.new')}</DialogTitle>
          <DialogDescription>{t('qr.formHint')}</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Field label={t('qr.name')}>
            <Input value={name} maxLength={80} placeholder={t('qr.nameExample')} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label={t('qr.url')}>
            <Input
              dir="ltr"
              inputMode="url"
              maxLength={400}
              placeholder="https://…"
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                test.reset();
              }}
            />
          </Field>
          {preview && <QrCode text={preview} className="mx-auto size-36 rounded border border-stone-200" />}
          <ProbeNote result={test.data} />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={!url.trim() || test.isPending} onClick={() => test.mutate()}>
              <FlaskConical />
              {t('qr.testUrl')}
            </Button>
            <Button type="submit" disabled={!name.trim() || !url.trim() || save.isPending}>
              {t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RedirectCard({ baseUrl, canSet, onSaved }: { baseUrl: string; canSet: boolean; onSaved: () => void }) {
  const { t } = useTranslation();
  const [value, setValue] = useState(baseUrl);
  const save = useMutation({
    mutationFn: () => api.put('/qr-links/base', { baseUrl: value.trim() }),
    onSuccess: () => {
      toast.success(t('common.saved'));
      onSaved();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">
          {t('qr.redirect')} <Badge tone={baseUrl ? 'success' : 'muted'}>{t(baseUrl ? 'qr.redirectOn' : 'qr.redirectOff')}</Badge>
        </CardTitle>
        <CardDescription>{t(baseUrl ? 'qr.redirectOnHint' : 'qr.redirectOffHint')}</CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <div className="min-w-60 flex-1">
            <Field label={t('qr.redirectUrl')}>
              <Input dir="ltr" value={value} placeholder="https://example.com/q" onChange={(e) => setValue(e.target.value)} />
            </Field>
          </div>
          <Button type="submit" disabled={value.trim() === baseUrl || save.isPending || !canSet}>
            <FlaskConical />
            {t('qr.redirectSave')}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
