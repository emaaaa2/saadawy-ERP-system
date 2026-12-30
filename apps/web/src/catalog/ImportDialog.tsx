import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Download, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ApiError } from '@/api';
import { errorToast } from '@/auth/auth';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Badge, Input, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { download } from '@/lib/format';

interface Preview {
  valid: boolean;
  issueCount: number;
  issues: { row: number; field?: string; message: string }[];
  summary: { updated: number; ignored: number; rows: number; products: number; variants: number; newCategories: string[]; newSubcategories: string[]; newBrands: string[] };
}

async function upload<T>(path: string, file: File): Promise<T> {
  const fd = new FormData();
  fd.append('file', file);
  const csrf = document.cookie.split('; ').find((c) => c.startsWith('csrf='))?.slice(5) ?? '';
  const res = await fetch(`/api/v1${path}`, { method: 'POST', body: fd, credentials: 'include', headers: { 'X-CSRF-Token': decodeURIComponent(csrf) } });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, body?.error?.code ?? 'HTTP_ERROR', body?.error?.message ?? res.statusText, body?.error?.details);
  return body as T;
}

/** Excel/CSV import with a mandatory preview step; the server re-validates on commit and imports all-or-nothing. */
export function ImportDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);

  const check = useMutation({
    mutationFn: () => upload<Preview>('/products-io/preview', file!),
    onSuccess: setPreview,
    onError: (e) => errorToast(e, t('common.error')),
  });
  const commit = useMutation({
    mutationFn: () => upload<{ created: number; updated: number }>('/products-io/commit', file!),
    onSuccess: (r) => {
      toast.success(t('importer.done', { count: r.created, updated: r.updated }));
      void qc.invalidateQueries({ queryKey: ['products'] });
      void qc.invalidateQueries({ queryKey: ['categories'] });
      void qc.invalidateQueries({ queryKey: ['brands'] });
      onClose();
    },
    onError: (e) => errorToast(e, t('common.error')),
  });

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t('importer.title')}</DialogTitle>
          <DialogDescription>{t('importer.allOrNothing')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" onClick={() => download('/products-io/template', 'saadawy-products-template.xlsx').catch(() => toast.error(t('common.error')))}>
            <Download />
            {t('importer.template')}
          </Button>
          <Input
            type="file"
            accept=".xlsx,.csv"
            className="max-w-sm"
            aria-label={t('importer.choose')}
            onChange={(e) => {
              setFile(e.target.files?.[0] ?? null);
              setPreview(null);
            }}
          />
          <Button variant="secondary" disabled={!file || check.isPending} onClick={() => check.mutate()}>
            {t('importer.preview')}
          </Button>
        </div>

        {preview && (
          <div className="grid gap-3">
            {preview.valid ? (
              <p className="flex items-center gap-2 rounded-md bg-sage/15 p-3 text-sm text-olive dark:text-sage">
                <CheckCircle2 className="size-4" />
                {t('importer.valid', { products: preview.summary.products, variants: preview.summary.variants, updated: preview.summary.updated })}
              </p>
            ) : (
              <p className="flex items-center gap-2 rounded-md bg-red-50 p-3 text-sm text-red-800 dark:bg-red-950 dark:text-red-300">
                <TriangleAlert className="size-4" />
                {t('importer.invalid', { count: preview.issueCount })}
              </p>
            )}
            {preview.summary.ignored > 0 && <p className="text-sm text-stone-500">{t('importer.ignored', { count: preview.summary.ignored })}</p>}
            {(preview.summary.newBrands.length > 0 || preview.summary.newCategories.length > 0) && (
              <div className="grid gap-2 text-sm">
                {preview.summary.newBrands.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="text-stone-500">{t('importer.newBrands')}:</span>
                    {preview.summary.newBrands.map((b) => (
                      <Badge key={b}>{b}</Badge>
                    ))}
                  </div>
                )}
                {preview.summary.newCategories.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="text-stone-500">{t('importer.newCategories')}:</span>
                    {[...preview.summary.newCategories, ...preview.summary.newSubcategories].map((c) => (
                      <Badge key={c}>{c}</Badge>
                    ))}
                  </div>
                )}
              </div>
            )}
            {preview.issues.length > 0 && (
              <div className="max-h-72 overflow-y-auto rounded-lg border border-stone-200">
                <Table>
                  <thead>
                    <Tr className="hover:bg-transparent">
                      <Th>{t('importer.row')}</Th>
                      <Th>{t('importer.field')}</Th>
                      <Th>{t('importer.problem')}</Th>
                    </Tr>
                  </thead>
                  <tbody>
                    {preview.issues.map((i, n) => (
                      <Tr key={n}>
                        <Td className="tabular">{i.row}</Td>
                        <Td dir="ltr" className="text-start text-xs text-stone-500">{i.field ?? '—'}</Td>
                        <Td>{i.message}</Td>
                      </Tr>
                    ))}
                  </tbody>
                </Table>
              </div>
            )}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button disabled={!preview?.valid || commit.isPending} onClick={() => commit.mutate()}>
            {t('importer.commit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
