import { useMutation } from '@tanstack/react-query';
import { ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api, ApiError } from '@/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Field, Input } from '@/components/ui/primitives';

export type OverridePermission = 'sales.discount.override' | 'sales.invoice.cancel' | 'sales.return.create';

/** Supervisor types their own credentials on the cashier's screen; returns a short-lived single-purpose token. */
export function ApprovalDialog({ permission, reason, onApproved, onClose }: { permission: OverridePermission; reason: string; onApproved: (token: string) => void; onClose: () => void }) {
  const { t } = useTranslation();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string>();
  const approve = useMutation({
    mutationFn: () => api.post<{ token: string; approver: { displayName: string } }>('/auth/approve-override', { username, password, permission }),
    onSuccess: (r) => {
      toast.success(t('pos.approved', { name: r.approver.displayName }));
      onApproved(r.token);
      onClose();
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : t('common.error')),
  });
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="size-5 text-gold" />
            {t('pos.approvalTitle')}
          </DialogTitle>
          <DialogDescription>
            {reason}
            <br />
            {t('pos.approvalHint')}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            setError(undefined);
            approve.mutate();
          }}
        >
          <Field label={t('auth.username')} error={error}>
            <Input dir="ltr" autoFocus autoComplete="off" value={username} onChange={(e) => setUsername(e.target.value)} required />
          </Field>
          <Field label={t('auth.password')}>
            <Input type="password" dir="ltr" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={approve.isPending}>
              {t('pos.approve')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
