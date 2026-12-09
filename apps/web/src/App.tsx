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
import { CustomerDetailPage, CustomersPage } from './customers/CustomersPages';
import { ExpensesPage } from './finance/ExpensesPage';
import { CarriersPage } from './shipping/CarriersPage';
import { AttendancePage } from './hr/AttendancePage';
import { EmployeeDetailPage, EmployeesPage } from './hr/EmployeesPages';
import { PayrollPage, PayrollRunPage } from './hr/PayrollPages';
import { ReportPage, ReportsCenterPage } from './reports/ReportsPages';
import { NotificationRulesPage, NotificationsPage } from './notifications/NotificationsPages';
import { SettingsPage } from './settings/SettingsPage';
import { SyncPage } from './sync/SyncPage';
import { BackupPage } from './backup/BackupPage';
import { OrderDetailPage, OrderFormPage, OrdersPage } from './shipping/OrdersPages';
import { LedgerPage } from './finance/LedgerPage';
import { TreasuryPage } from './finance/TreasuryPage';
import { PurchaseDetailPage, PurchaseFormPage, PurchasesPage } from './purchasing/PurchasesPages';
import { SupplierDetailPage, SuppliersPage } from './purchasing/SuppliersPages';
import { InvoiceDetailPage, InvoicesPage } from './pos/InvoicesPages';
import { PosPage } from './pos/PosPage';
import { ShiftsPage } from './pos/ShiftsPage';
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
        <Route path="pos" element={<RequirePermission permission="sales.invoice.create"><PosPage /></RequirePermission>} />
        <Route path="invoices" element={<RequirePermission permission="sales.invoice.view"><InvoicesPage /></RequirePermission>} />
        <Route path="invoices/:id" element={<RequirePermission permission="sales.invoice.view"><InvoiceDetailPage /></RequirePermission>} />
        <Route path="shifts" element={<RequirePermission permission="shifts.manage"><ShiftsPage /></RequirePermission>} />
        <Route path="suppliers" element={<RequirePermission permission="purchases.manage"><SuppliersPage /></RequirePermission>} />
        <Route path="suppliers/:id" element={<RequirePermission permission="purchases.manage"><SupplierDetailPage /></RequirePermission>} />
        <Route path="purchases" element={<RequirePermission permission="purchases.manage"><PurchasesPage /></RequirePermission>} />
        <Route path="purchases/new" element={<RequirePermission permission="purchases.manage"><PurchaseFormPage /></RequirePermission>} />
        <Route path="purchases/:id" element={<RequirePermission permission="purchases.manage"><PurchaseDetailPage /></RequirePermission>} />
        <Route path="purchases/:id/edit" element={<RequirePermission permission="purchases.manage"><PurchaseFormPage /></RequirePermission>} />
        <Route path="cash" element={<RequirePermission permission="finance.accounts.manage"><TreasuryPage /></RequirePermission>} />
        <Route path="expenses" element={<RequirePermission permission="finance.expenses.create"><ExpensesPage /></RequirePermission>} />
        <Route path="ledger" element={<RequirePermission permission="finance.ledger.view"><LedgerPage /></RequirePermission>} />
        <Route path="customers" element={<RequirePermission permission="customers.manage"><CustomersPage /></RequirePermission>} />
        <Route path="customers/:id" element={<RequirePermission permission="customers.manage"><CustomerDetailPage /></RequirePermission>} />
        <Route path="orders" element={<RequirePermission permission="shipping.manage"><OrdersPage /></RequirePermission>} />
        <Route path="orders/new" element={<RequirePermission permission="shipping.manage"><OrderFormPage /></RequirePermission>} />
        <Route path="orders/:id" element={<RequirePermission permission="shipping.manage"><OrderDetailPage /></RequirePermission>} />
        <Route path="carriers" element={<RequirePermission permission="shipping.manage"><CarriersPage /></RequirePermission>} />
        <Route path="reports" element={<RequirePermission permission="reports.view"><ReportsCenterPage /></RequirePermission>} />
        <Route path="reports/:key" element={<RequirePermission permission="reports.view"><ReportPage /></RequirePermission>} />
        <Route path="employees" element={<RequirePermission permission="hr.employees.manage"><EmployeesPage /></RequirePermission>} />
        <Route path="employees/:id" element={<RequirePermission permission="hr.employees.manage"><EmployeeDetailPage /></RequirePermission>} />
        <Route path="attendance" element={<RequirePermission permission="hr.employees.manage"><AttendancePage /></RequirePermission>} />
        <Route path="payroll" element={<RequirePermission permission="hr.payroll.manage"><PayrollPage /></RequirePermission>} />
        <Route path="payroll/runs/:id" element={<RequirePermission permission="hr.payroll.manage"><PayrollRunPage /></RequirePermission>} />
        <Route path="settings" element={<RequirePermission permission="settings.manage"><SettingsPage /></RequirePermission>} />
        <Route path="notifications" element={<NotificationsPage />} />
        <Route path="sync" element={<RequirePermission permission="sync.manage"><SyncPage /></RequirePermission>} />
        <Route path="backups" element={<RequirePermission permission="backup.manage"><BackupPage /></RequirePermission>} />
        <Route path="notifications/rules" element={<RequirePermission permission="settings.manage"><NotificationRulesPage /></RequirePermission>} />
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
