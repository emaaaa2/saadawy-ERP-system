import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Languages, Moon, Sun } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import { api, ApiError, type Me } from '@/api';
import { errorToast, ME_KEY, useAuth } from '@/auth/auth';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle, Field, Input } from '@/components/ui/primitives';
import { formatDateTime } from '@/i18n';
import { usePrefs } from '@/prefs';

function AuthShell({ children, wide }: { children: ReactNode; wide?: boolean }) {
  const { t } = useTranslation();
  const prefs = usePrefs();
  return (
    <div className="flex min-h-full flex-col items-center justify-center gap-6 bg-page p-4">
      <div className="fixed end-4 top-4 flex gap-2">
        <Button variant="ghost" size="icon" onClick={prefs.toggleTheme}>
          {prefs.theme === 'dark' ? <Sun /> : <Moon />}
        </Button>
        <Button variant="ghost" size="sm" onClick={prefs.toggleLocale}>
          <Languages />
          {t('language')}
        </Button>
      </div>
      {/* Website logo: olive on the light page, beige in dark mode (same as the store). */}
      <div className="flex flex-col items-center gap-1">
        <img src="/brand/logo-trimmed.svg" alt={t('appName')} className="h-28 w-auto dark:hidden" />
        <img src="/brand/logo-trimmed-beige.svg" alt={t('appName')} className="hidden h-28 w-auto dark:block" />
        <p className="text-xs tracking-wide text-taupe">ERP & POS</p>
      </div>
      <Card className={wide ? 'w-full max-w-2xl' : 'w-full max-w-sm'}>{children}</Card>
    </div>
  );
}

export function LoginPage() {
  const { t, i18n } = useTranslation();
  const { setMe } = useAuth();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);

  const login = useMutation({
    mutationFn: () => api.post<Me>('/auth/login', { username, password }),
    onSuccess: (me) => setMe(me),
    onError: (e) => {
      if (e instanceof ApiError && e.code === 'ACCOUNT_LOCKED' && typeof e.details?.lockedUntil === 'string') {
        setError(t('auth.lockedUntil', { time: formatDateTime(e.details.lockedUntil, i18n.language as 'ar' | 'en') }));
      } else setError(e instanceof ApiError ? e.message : t('common.error'));
    },
  });

  // On the owner's own computer, with AUTO_LOGIN_USER set and that account without a password, skip this page.
  useEffect(() => {
    api.post<Me | undefined>('/auth/auto').then((me) => me && setMe(me)).catch(() => undefined);
  }, [setMe]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    login.mutate();
  };

  return (
    <AuthShell>
      <CardHeader>
        <CardTitle>{t('auth.loginTitle')}</CardTitle>
        <CardDescription>{t('auth.loginSubtitle')}</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} className="grid gap-4">
          <Field label={t('auth.username')} htmlFor="username">
            <Input id="username" autoComplete="username" autoFocus dir="ltr" value={username} onChange={(e) => setUsername(e.target.value)} required />
          </Field>
          <Field label={t('auth.password')} htmlFor="password">
            <Input id="password" type="password" autoComplete="current-password" dir="ltr" value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
          {error && <p role="alert" className="rounded-md bg-red-50 p-2 text-sm text-red-800 dark:bg-red-950 dark:text-red-300">{error}</p>}
          <Button type="submit" size="lg" disabled={login.isPending}>
            {t('auth.login')}
          </Button>
        </form>
      </CardContent>
    </AuthShell>
  );
}

export function SetupPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { setMe } = useAuth();
  const [form, setForm] = useState({
    companyNameAr: 'Saadawy Store',
    companyNameEn: 'Saadawy Store',
    branchCode: '01',
    branchNameAr: '',
    username: '',
    displayName: '',
    password: '',
    confirm: '',
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const setup = useMutation({
    mutationFn: () =>
      api.post<Me>('/setup', {
        companyNameAr: form.companyNameAr,
        companyNameEn: form.companyNameEn || undefined,
        branchCode: form.branchCode,
        branchNameAr: form.branchNameAr,
        admin: { username: form.username, displayName: form.displayName, password: form.password },
      }),
    onSuccess: (me) => {
      qc.setQueryData(['setup-status'], { needsSetup: false });
      setMe(me);
      toast.success(t('common.saved'));
    },
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (form.password !== form.confirm) return setErrors({ confirm: t('auth.mismatch') });
    setErrors({});
    setup.mutate();
  };

  return (
    <AuthShell wide>
      <CardHeader>
        <CardTitle>{t('setup.title')}</CardTitle>
        <CardDescription>{t('setup.subtitle')}</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} className="grid gap-6">
          <fieldset className="grid gap-4 sm:grid-cols-2">
            <legend className="mb-2 text-sm font-semibold text-gold">{t('setup.company')}</legend>
            <Field label={t('setup.companyNameAr')} error={errors.companyNameAr}>
              <Input value={form.companyNameAr} onChange={set('companyNameAr')} required />
            </Field>
            <Field label={t('setup.companyNameEn')} error={errors.companyNameEn}>
              <Input dir="ltr" value={form.companyNameEn} onChange={set('companyNameEn')} />
            </Field>
            <Field label={t('setup.branchNameAr')} error={errors.branchNameAr}>
              <Input value={form.branchNameAr} onChange={set('branchNameAr')} required />
            </Field>
            <Field label={t('setup.branchCode')} error={errors.branchCode}>
              <Input dir="ltr" value={form.branchCode} onChange={set('branchCode')} required maxLength={10} />
            </Field>
          </fieldset>
          <fieldset className="grid gap-4 sm:grid-cols-2">
            <legend className="mb-2 text-sm font-semibold text-gold">{t('setup.admin')}</legend>
            <Field label={t('setup.displayName')} error={errors['admin.displayName']}>
              <Input value={form.displayName} onChange={set('displayName')} required />
            </Field>
            <Field label={t('auth.username')} error={errors['admin.username']}>
              <Input dir="ltr" autoComplete="username" value={form.username} onChange={set('username')} required />
            </Field>
            <Field label={t('auth.password')} error={errors['admin.password']} hint={t('auth.passwordHint')}>
              <Input type="password" dir="ltr" autoComplete="new-password" value={form.password} onChange={set('password')} required />
            </Field>
            <Field label={t('auth.confirmPassword')} error={errors.confirm}>
              <Input type="password" dir="ltr" autoComplete="new-password" value={form.confirm} onChange={set('confirm')} required />
            </Field>
          </fieldset>
          <Button type="submit" size="lg" disabled={setup.isPending}>
            {t('setup.finish')}
          </Button>
        </form>
      </CardContent>
    </AuthShell>
  );
}

/** Used both as the forced first-login screen and from the user menu. */
export function ChangePasswordPage({ forced }: { forced?: boolean }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [form, setForm] = useState({ currentPassword: '', newPassword: '', confirm: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  const change = useMutation({
    mutationFn: () => api.post('/auth/change-password', { currentPassword: form.currentPassword, newPassword: form.newPassword }),
    onSuccess: async () => {
      toast.success(t('auth.changed'));
      await qc.invalidateQueries({ queryKey: ME_KEY });
      if (!forced) navigate('/');
    },
    onError: (e) => setErrors(errorToast(e, t('common.error'))),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (form.newPassword !== form.confirm) return setErrors({ confirm: t('auth.mismatch') });
    setErrors({});
    change.mutate();
  };

  const body = (
    <>
      <CardHeader>
        <CardTitle>{t('nav.changePassword')}</CardTitle>
        {forced && <CardDescription>{t('auth.mustChange')}</CardDescription>}
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} className="grid gap-4">
          <Field label={t('auth.currentPassword')} error={errors.currentPassword}>
            <Input type="password" dir="ltr" autoComplete="current-password" value={form.currentPassword} onChange={set('currentPassword')} />
          </Field>
          <Field label={t('auth.newPassword')} error={errors.newPassword} hint={t('auth.passwordHint')}>
            <Input type="password" dir="ltr" autoComplete="new-password" value={form.newPassword} onChange={set('newPassword')} required />
          </Field>
          <Field label={t('auth.confirmPassword')} error={errors.confirm}>
            <Input type="password" dir="ltr" autoComplete="new-password" value={form.confirm} onChange={set('confirm')} required />
          </Field>
          <Button type="submit" disabled={change.isPending}>
            {t('common.save')}
          </Button>
        </form>
      </CardContent>
    </>
  );

  return forced ? <AuthShell>{body}</AuthShell> : <Card className="max-w-md">{body}</Card>;
}
