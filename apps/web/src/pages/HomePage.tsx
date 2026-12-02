import { useTranslation } from 'react-i18next';
import { useAuth } from '@/auth/auth';
import { PageHeader, StatusDot, useHealth } from '@/components/Layout';
import { Badge, Card, CardContent, CardHeader, CardTitle } from '@/components/ui/primitives';
import { formatDateTime, type Locale } from '@/i18n';

export function HomePage() {
  const { t, i18n } = useTranslation();
  const { me } = useAuth();
  const health = useHealth();
  const locale = i18n.language as Locale;
  const serverOk = health.isSuccess;
  const dbOk = health.data?.database === 'up';

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader title={t('home.welcome', { name: me?.user.displayName })} subtitle={t('home.nextModules')} />
      <div className="grid gap-4 md:grid-cols-3">
        <Card className="md:col-span-2">
          <CardHeader>
            <CardTitle>{t('home.systemStatus')}</CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="grid gap-3 sm:grid-cols-2">
              {[
                { label: t('server'), value: health.isPending ? t('checking') : serverOk ? t('online') : t('offline'), dot: serverOk },
                { label: t('database'), value: health.isPending ? t('checking') : dbOk ? t('online') : t('offline'), dot: dbOk },
                { label: t('migrations'), value: String(health.data?.migrations ?? '—') },
                { label: t('serverTime'), value: health.data ? formatDateTime(health.data.serverTime, locale) : '—' },
              ].map((item) => (
                <div key={item.label} className="rounded-lg bg-tint/30 p-4">
                  <dt className="text-xs text-stone-500">{item.label}</dt>
                  <dd className="mt-1 flex items-center gap-2 font-medium tabular">
                    {item.dot !== undefined && <StatusDot ok={item.dot} pending={health.isPending} />}
                    {item.value}
                  </dd>
                </div>
              ))}
            </dl>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>{t('home.yourRoles')}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            {me?.roles.map((r) => <Badge key={r.id}>{locale === 'ar' ? r.nameAr : r.nameEn}</Badge>)}
          </CardContent>
          <CardHeader className="pt-2">
            <CardTitle>{t('home.yourBranches')}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            {me?.branches.map((b) => (
              <Badge key={b.id} tone="success">
                {b.code} · {b.nameAr}
              </Badge>
            ))}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
