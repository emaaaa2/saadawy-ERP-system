import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router';
import { Toaster } from 'sonner';
import { api } from './api';
import { useAuth } from './auth/auth';
import { Layout } from './components/Layout';
import { ChangePasswordPage, LoginPage, SetupPage } from './pages/AuthPages';
import { HomePage } from './pages/HomePage';
import { RolesPage } from './pages/RolesPage';
import { AuditPage, MySessionsPage } from './pages/SessionsAuditPages';
import { UsersPage } from './pages/UsersPage';
import { BarcodePrintPage } from './catalog/BarcodePrintPage';
import { ProductDetailPage } from './catalog/ProductDetailPage';
import { ProductFormPage } from './catalog/ProductFormPage';
import { ProductsPage } from './catalog/ProductsPage';
import { TaxonomyPage } from './catalog/TaxonomyPage';
import { InventoryPage } from './inventory/InventoryPage';
import { StocktakeDetailPage, StocktakesPage } from './inventory/StocktakePages';
import { usePrefs } from './prefs';

function Splash({ text }: { text: string }) {
  return <div className="grid h-full place-items-center text-sm text-stone-500">{text}</div>;
}

/** Route guard: the server is the real gatekeeper, this only avoids showing pages the user cannot use. */
function RequirePermission({ permission, children }: { permission: string; children: React.ReactNode }) {
  const { can } = useAuth();
  return can(permission) ? <>{children}</> : <Navigate to="/" replace />;
}

function Gate() {
  const { t } = useTranslation();
  const { me, loading } = useAuth();
  const setup = useQuery({
    queryKey: ['setup-status'],
    queryFn: ({ signal }) => api.get<{ needsSetup: boolean }>('/setup/status', signal),
    staleTime: Infinity,
    retry: 2,
  });

  if (setup.isPending || loading) return <Splash text={t('common.loading')} />;
  if (setup.isError) return <Splash text={`${t('server')}: ${t('offline')}`} />;
  if (setup.data.needsSetup && !me) return <SetupPage />;
  if (!me) return <LoginPage />;
  if (me.user.mustChangePassword) return <ChangePasswordPage forced />;

  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<HomePage />} />
        <Route path="users" element={<RequirePermission permission="users.manage"><UsersPage /></RequirePermission>} />
        <Route path="roles" element={<RequirePermission permission="users.manage"><RolesPage /></RequirePermission>} />
        <Route path="audit" element={<RequirePermission permission="audit.view"><AuditPage /></RequirePermission>} />
        <Route path="products" element={<RequirePermission permission="products.view"><ProductsPage /></RequirePermission>} />
        <Route path="products/new" element={<RequirePermission permission="products.create"><ProductFormPage /></RequirePermission>} />
        <Route path="products/:id" element={<RequirePermission permission="products.view"><ProductDetailPage /></RequirePermission>} />
        <Route path="products/:id/edit" element={<RequirePermission permission="products.update"><ProductFormPage /></RequirePermission>} />
        <Route path="taxonomy" element={<RequirePermission permission="products.view"><TaxonomyPage /></RequirePermission>} />
        <Route path="barcodes" element={<RequirePermission permission="barcodes.print"><BarcodePrintPage /></RequirePermission>} />
        <Route path="inventory" element={<RequirePermission permission="inventory.view"><InventoryPage /></RequirePermission>} />
        <Route path="stocktakes" element={<RequirePermission permission="stocktake.count"><StocktakesPage /></RequirePermission>} />
        <Route path="stocktakes/:id" element={<RequirePermission permission="stocktake.count"><StocktakeDetailPage /></RequirePermission>} />
        <Route path="sessions" element={<MySessionsPage />} />
        <Route path="change-password" element={<ChangePasswordPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}

export function App() {
  const prefs = usePrefs();
  return (
    <BrowserRouter>
      <Gate />
      <Toaster position="top-center" richColors dir={prefs.locale === 'ar' ? 'rtl' : 'ltr'} theme={prefs.theme} />
    </BrowserRouter>
  );
}
