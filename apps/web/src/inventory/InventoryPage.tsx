import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Boxes, CalendarClock, PackageX, Plus, TrendingDown } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { api } from '@/api';
import { useAuth } from '@/auth/auth';
import type { Page } from '@/catalog/types';
import { PageHeader } from '@/components/Layout';
import { Button } from '@/components/ui/button';
import { Badge, Card, CardContent, Input, Table, Td, Th, Tr } from '@/components/ui/primitives';
import { formatDateTime, type Locale } from '@/i18n';
import { formatDate, formatMoney, formatNumber } from '@/lib/format';
import { cn } from '@/lib/utils';
import { AdjustmentDialog } from './AdjustmentDialog';

interface Summary {
  costValue: string | null;
  retailValue: string;
  units: number;
  reserved: number;
  activeProducts: number;
  outOfStock: number;
  lowStock: number;
  expiredBatches: number;
  expiringBatches: number;
  expiryWarningDays: number;
}

interface AdjustmentRow {
  id: string;
  number: string;
  type: string;
  reason: string;
  totalCost: string;
  createdAt: string;
  userName: string | null;
}

interface ExpiryRow {
  batchId: string;
  batchNumber: string;
  expiryDate: string;
  onHand: number;
  variantName: string | null;
  productId: string;
  code: number;
  nameAr: string;
}

function Stat({ label, value, icon, tone, to }: { label: string; value: ReactNode; icon: ReactNode; tone?: 'danger' | 'warning'; to?: string }) {
  const body = (
    <Card className={cn('h-full transition-colors', to && 'hover:border-gold')}>
      <CardContent className="flex items-center gap-3 pt-5">
        <div
          className={cn(
            'grid size-10 shrink-0 place-items-center rounded-lg [&_svg]:size-5',
            tone === 'danger' ? 'bg-red-100 text-red-700 dark:bg-red-950' : tone === 'warning' ? 'bg-champagne/50 text-gold' : 'bg-sage/15 text-olive dark:text-sage',
          )}
        >
          {icon}
        </div>
        <div className="min-w-0">
          <p className="truncate text-xs text-stone-500">{label}</p>
          <p className="text-lg font-semibold tabular">{value}</p>
        </div>
      </CardContent>
    </Card>
  );
  return to ? <Link to={to}>{body}</Link> : body;
}

export function InventoryPage() {
  const { t, i18n } = useTranslation();
  const locale = i18n.language as Locale;
  const { can } = useAuth();
  const [tab, setTab] = useState<'adjustments' | 'expiry'>('adjustments');
  const [adjusting, setAdjusting] = useState(false);
  const [page, setPage] = useState(1);
  const [withinDays, setWithinDays] = useState('');

  const summary = useQuery({ queryKey: ['inventory', 'summary'], queryFn: ({ signal }) => api.get<Summary>('/inventory/summary', signal) });
  const adjustments = useQuery({
    queryKey: ['inventory', 'adjustments', page],
    queryFn: ({ signal }) => api.get<Page<AdjustmentRow>>(`/inventory/adjustments?page=${page}&pageSize=25`, signal),
    enabled: tab === 'adjustments',
  });
  const expiry = useQuery({
    queryKey: ['inventory', 'expiry', withinDays],
    queryFn: ({ signal }) => api.get<ExpiryRow[]>(`/inventory/expiry${withinDays ? `?withinDays=${withinDays}` : ''}`, signal),
    enabled: tab === 'expiry',
  });
  const s = summary.data;
  const pages = Math.max(1, Math.ceil((adjustments.data?.total ?? 0) / 25));
  const today = Date.now();

  return (
    <div className="mx-auto grid max-w-7xl gap-4">
      <PageHeader
        title={t('inventory.title')}
        subtitle={t('inventory.subtitle')}
        actions={
          can('inventory.manage') && (
            <Button onClick={() => setAdjusting(true)}>
              <Plus />
              {t('inventory.newAdjustment')}
            </Button>
          )
        }
      />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        {s?.costValue !== null && <Stat label={t('inventory.costValue')} value={formatMoney(s?.costValue, locale)} icon={<Boxes />} />}
        <Stat label={t('inventory.retailValue')} value={formatMoney(s?.retailValue, locale)} icon={<Boxes />} />
        <Stat label={t('inventory.units')} value={formatNumber(s?.units, locale)} icon={<Boxes />} />
        <Stat label={t('inventory.outOfStock')} value={formatNumber(s?.outOfStock, locale)} icon={<PackageX />} tone="danger" to="/products?stock=OUT" />
        <Stat label={t('inventory.lowStock')} value={formatNumber(s?.lowStock, locale)} icon={<TrendingDown />} tone="warning" to="/products?stock=LOW" />
        <Stat
          label={`${t('inventory.expiring')} / ${t('inventory.expired')}`}
          value={`${formatNumber(s?.expiringBatches, locale)} / ${formatNumber(s?.expiredBatches, locale)}`}
          icon={<CalendarClock />}
          tone={s?.expiredBatches ? 'danger' : 'warning'}
          to="/products?expiry=SOON"
        />
      </div>

      <div className="flex gap-1 overflow-x-auto border-b border-stone-200">
        {(['adjustments', 'expiry'] as const).map((k) => (
          <button
            key={k}
            onClick={() => setTab(k)}
            className={cn('-mb-px shrink-0 whitespace-nowrap border-b-2 px-4 py-2 text-sm', tab === k ? 'border-gold font-semibold' : 'border-transparent text-stone-500 hover:text-ink')}
          >
            {t(k === 'adjustments' ? 'inventory.adjustments' : 'inventory.expiryTab')}
          </button>
        ))}
      </div>

      {tab === 'adjustments' && (
        <Card>
          <Table>
            <thead>
              <Tr className="hover:bg-transparent">
                <Th>{t('inventory.number')}</Th>
                <Th>{t('catalog.date')}</Th>
                <Th>{t('catalog.type')}</Th>
                <Th>{t('catalog.reason')}</Th>
                <Th>{t('inventory.value')}</Th>
                <Th>{t('catalog.user')}</Th>
              </Tr>
            </thead>
            <tbody>
              {adjustments.data?.items.map((a) => (
                <Tr key={a.id}>
                  <Td dir="ltr" className="text-start font-medium tabular">{a.number}</Td>
                  <Td className="whitespace-nowrap tabular">{formatDateTime(a.createdAt, locale)}</Td>
                  <Td>
                    <Badge tone={a.type === 'ADJUSTMENT' ? 'default' : 'danger'}>{t(`movement.${a.type}` as never)}</Badge>
                  </Td>
                  <Td className="max-w-72 truncate" title={a.reason}>
                    {a.reason}
                  </Td>
                  <Td className={cn('tabular', Number(a.totalCost) < 0 ? 'text-red-700' : 'text-sage')} dir="ltr">
                    {formatMoney(a.totalCost, locale)}
                  </Td>
                  <Td>{a.userName ?? '—'}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
          {adjustments.data?.items.length === 0 && <p className="p-6 text-center text-sm text-stone-500">{t('common.none')}</p>}
          <div className="flex items-center justify-between border-t border-stone-200 p-3 text-sm">
            <span className="text-stone-500">{t('common.page', { page, pages })}</span>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>
                {t('common.previous')}
              </Button>
              <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>
                {t('common.next')}
              </Button>
            </div>
          </div>
        </Card>
      )}

      {tab === 'expiry' && (
        <Card>
          <div className="flex items-center gap-2 border-b border-stone-200 p-3 text-sm">
            <span className="text-stone-500">{t('inventory.withinDays')}</span>
            <Input className="w-24" type="number" dir="ltr" placeholder={String(s?.expiryWarningDays ?? 60)} value={withinDays} onChange={(e) => setWithinDays(e.target.value)} />
          </div>
          <Table>
            <thead>
              <Tr className="hover:bg-transparent">
                <Th>{t('catalog.code')}</Th>
                <Th>{t('catalog.name')}</Th>
                <Th>{t('catalog.batch')}</Th>
                <Th>{t('catalog.expiryDate')}</Th>
                <Th>{t('inventory.daysLeft')}</Th>
                <Th>{t('catalog.onHand')}</Th>
              </Tr>
            </thead>
            <tbody>
              {expiry.data?.map((b) => {
                const days = Math.ceil((new Date(b.expiryDate).getTime() - today) / 86_400_000);
                return (
                  <Tr key={b.batchId}>
                    <Td className="tabular">
                      <Link className="hover:underline" to={`/products/${b.productId}`}>
                        {b.code}
                      </Link>
                    </Td>
                    <Td>
                      {b.nameAr}
                      {b.variantName && <span className="text-stone-500"> — {b.variantName}</span>}
                    </Td>
                    <Td dir="ltr" className="text-start tabular">{b.batchNumber}</Td>
                    <Td className="whitespace-nowrap">{formatDate(b.expiryDate, locale)}</Td>
                    <Td>
                      <Badge tone={days < 0 ? 'danger' : 'warning'}>
                        {days < 0 ? (
                          <>
                            <AlertTriangle className="me-1 size-3" />
                            {t('inventory.expiredAgo', { count: -days })}
                          </>
                        ) : (
                          t('inventory.days', { count: days })
                        )}
                      </Badge>
                    </Td>
                    <Td className="tabular">{b.onHand}</Td>
                  </Tr>
                );
              })}
            </tbody>
          </Table>
          {expiry.data?.length === 0 && <p className="p-6 text-center text-sm text-stone-500">{t('common.none')}</p>}
        </Card>
      )}

      {adjusting && <AdjustmentDialog onClose={() => setAdjusting(false)} />}
    </div>
  );
}
