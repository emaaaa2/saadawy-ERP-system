import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router';
import { Toaster } from 'sonner';
import { api } from './api';
import { useAuth } from './auth/auth';
import { Layout } from './components/Layout';
import { ChangePasswordPage, LoginPage, SetupPage } from './pages/AuthPages';
import { HomePage } from './pages/HomePage';
import { page, prefetchPages } from './lazyPage';
import { usePrefs } from './prefs';

// Every page below is its own chunk, fetched the first time it is opened (or while the app is idle).
const pos = () => import('./pos/PosPage');
const PosPage = page(pos, 'PosPage');
const RolesPage = page(() => import('./pages/RolesPage'), 'RolesPage');
const sessionsAudit = () => import('./pages/SessionsAuditPages');
const AuditPage = page(sessionsAudit, 'AuditPage');
const MySessionsPage = page(sessionsAudit, 'MySessionsPage');
const UsersPage = page(() => import('./pages/UsersPage'), 'UsersPage');
const BarcodePrintPage = page(() => import('./catalog/BarcodePrintPage'), 'BarcodePrintPage');
const ProductDetailPage = page(() => import('./catalog/ProductDetailPage'), 'ProductDetailPage');
const ProductFormPage = page(() => import('./catalog/ProductFormPage'), 'ProductFormPage');
const ProductsPage = page(() => import('./catalog/ProductsPage'), 'ProductsPage');
const TaxonomyPage = page(() => import('./catalog/TaxonomyPage'), 'TaxonomyPage');
const InventoryPage = page(() => import('./inventory/InventoryPage'), 'InventoryPage');
const stocktakes = () => import('./inventory/StocktakePages');
const StocktakesPage = page(stocktakes, 'StocktakesPage');
const StocktakeDetailPage = page(stocktakes, 'StocktakeDetailPage');
const customers = () => import('./customers/CustomersPages');
const CustomersPage = page(customers, 'CustomersPage');
const CustomerDetailPage = page(customers, 'CustomerDetailPage');
const ExpensesPage = page(() => import('./finance/ExpensesPage'), 'ExpensesPage');
const CarriersPage = page(() => import('./shipping/CarriersPage'), 'CarriersPage');
const AttendancePage = page(() => import('./hr/AttendancePage'), 'AttendancePage');
const employees = () => import('./hr/EmployeesPages');
const EmployeesPage = page(employees, 'EmployeesPage');
const EmployeeDetailPage = page(employees, 'EmployeeDetailPage');
const payroll = () => import('./hr/PayrollPages');
const PayrollPage = page(payroll, 'PayrollPage');
const PayrollRunPage = page(payroll, 'PayrollRunPage');
const reports = () => import('./reports/ReportsPages');
const ReportsCenterPage = page(reports, 'ReportsCenterPage');
const ReportPage = page(reports, 'ReportPage');
const notifications = () => import('./notifications/NotificationsPages');
const NotificationsPage = page(notifications, 'NotificationsPage');
const NotificationRulesPage = page(notifications, 'NotificationRulesPage');
const SettingsPage = page(() => import('./settings/SettingsPage'), 'SettingsPage');
const SyncPage = page(() => import('./sync/SyncPage'), 'SyncPage');
const BackupPage = page(() => import('./backup/BackupPage'), 'BackupPage');
const orders = () => import('./shipping/OrdersPages');
const OrdersPage = page(orders, 'OrdersPage');
const OrderFormPage = page(orders, 'OrderFormPage');
const OrderDetailPage = page(orders, 'OrderDetailPage');
const LedgerPage = page(() => import('./finance/LedgerPage'), 'LedgerPage');
const TreasuryPage = page(() => import('./finance/TreasuryPage'), 'TreasuryPage');
const DrawingsPage = page(() => import('./finance/DrawingsPage'), 'DrawingsPage');
const purchases = () => import('./purchasing/PurchasesPages');
const PurchasesPage = page(purchases, 'PurchasesPage');
const PurchaseFormPage = page(purchases, 'PurchaseFormPage');
const PurchaseDetailPage = page(purchases, 'PurchaseDetailPage');
const suppliers = () => import('./purchasing/SuppliersPages');
const SuppliersPage = page(suppliers, 'SuppliersPage');
const SupplierDetailPage = page(suppliers, 'SupplierDetailPage');
const invoices = () => import('./pos/InvoicesPages');
const InvoicesPage = page(invoices, 'InvoicesPage');
const InvoiceDetailPage = page(invoices, 'InvoiceDetailPage');
const ReturnsPage = page(() => import('./pos/ReturnsPage'), 'ReturnsPage');
const VouchersPage = page(() => import('./pos/VouchersPage'), 'VouchersPage');
const QrPage = page(() => import('./settings/QrPage'), 'QrPage');
const ShiftsPage = page(() => import('./pos/ShiftsPage'), 'ShiftsPage');

// The till comes first so a cashier never waits on it.
const PREFETCH = [pos, invoices, () => import('./catalog/ProductsPage'), customers, () => import('./inventory/InventoryPage'), reports];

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
  const signedIn = !!me && !me.user.mustChangePassword;
  useEffect(() => {
    if (signedIn) prefetchPages(PREFETCH);
  }, [signedIn]);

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
        <Route path="returns" element={<RequirePermission permission="sales.invoice.view"><ReturnsPage /></RequirePermission>} />
        <Route path="vouchers" element={<RequirePermission permission="sales.invoice.view"><VouchersPage /></RequirePermission>} />
        <Route path="shifts" element={<RequirePermission permission="shifts.manage"><ShiftsPage /></RequirePermission>} />
        <Route path="suppliers" element={<RequirePermission permission="purchases.manage"><SuppliersPage /></RequirePermission>} />
        <Route path="suppliers/:id" element={<RequirePermission permission="purchases.manage"><SupplierDetailPage /></RequirePermission>} />
        <Route path="purchases" element={<RequirePermission permission="purchases.manage"><PurchasesPage /></RequirePermission>} />
        <Route path="purchases/new" element={<RequirePermission permission="purchases.manage"><PurchaseFormPage /></RequirePermission>} />
        <Route path="purchases/:id" element={<RequirePermission permission="purchases.manage"><PurchaseDetailPage /></RequirePermission>} />
        <Route path="purchases/:id/edit" element={<RequirePermission permission="purchases.manage"><PurchaseFormPage /></RequirePermission>} />
        <Route path="cash" element={<RequirePermission permission="finance.accounts.manage"><TreasuryPage /></RequirePermission>} />
        <Route path="drawings" element={<RequirePermission permission="finance.accounts.manage"><DrawingsPage /></RequirePermission>} />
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
        <Route path="qr" element={<RequirePermission permission="settings.manage"><QrPage /></RequirePermission>} />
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
