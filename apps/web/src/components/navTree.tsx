import {
  Banknote,
  Barcode,
  BarChart3,
  BookOpen,
  Boxes,
  CalendarCheck,
  ChevronLeft,
  ClipboardCheck,
  ClipboardPlus,
  Clock,
  Contact,
  DatabaseBackup,
  FileText,
  FolderTree,
  IdCard,
  Landmark,
  Package,
  PackageCheck,
  PackagePlus,
  QrCode,
  ReceiptText,
  RefreshCw,
  ScrollText,
  Search,
  Settings,
  ShieldCheck,
  ShoppingBasket,
  ShoppingCart,
  Truck,
  Undo2,
  Ticket,
  UserPlus,
  Users,
  Wallet,
  PieChart,
  LayoutDashboard,
  HandCoins,
} from 'lucide-react';
import type { ReactNode } from 'react';

/**
 * The sidebar, named and grouped as in the shop's old system ("الأصناف و الفروع" → "مدخلات" / "تقارير", …), so the
 * staff find each page where they are used to. Old pages with no counterpart here are left out; pages the old system
 * did not have keep their own names. English labels are for the English interface only.
 */
export interface NavLeaf {
  to: string;
  ar: string;
  en: string;
  icon: ReactNode;
  /** All of these are needed to see the link (the page and the server check them again). */
  perms?: string[];
}
export interface NavSection {
  ar: string;
  en: string;
  items: NavLeaf[];
}
export interface NavGroupDef {
  key: string;
  ar: string;
  en: string;
  icon: ReactNode;
  sections: NavSection[];
}

const bullet = <ChevronLeft className="rtl:rotate-0 ltr:rotate-180" />;
/** A report link; reports also need reports.view. */
const report = (key: string, ar: string, en: string, perms: string[] = []): NavLeaf => ({ to: `/reports/${key}`, ar, en, icon: bullet, perms: ['reports.view', ...perms] });

export const NAV_TOP: NavLeaf[] = [
  { to: '/', ar: 'الرئيسية', en: 'Home', icon: <LayoutDashboard /> },
  { to: '/reports', ar: 'كل التقارير', en: 'All reports', icon: <BarChart3 />, perms: ['reports.view'] },
];

export const NAV_GROUPS: NavGroupDef[] = [
  {
    key: 'catalog',
    ar: 'الأصناف و الفروع',
    en: 'Items & branches',
    icon: <Package />,
    sections: [
      {
        ar: 'مدخلات الأصناف والفروع',
        en: 'Items — entry',
        items: [
          { to: '/products/new', ar: 'إضافة صنف', en: 'New item', icon: <ClipboardPlus />, perms: ['products.create'] },
          { to: '/products', ar: 'بحث الاصناف', en: 'Item search', icon: <Search />, perms: ['products.view'] },
          { to: '/taxonomy', ar: 'الأنواع والبراندات', en: 'Types & brands', icon: <FolderTree />, perms: ['products.view'] },
          { to: '/barcodes', ar: 'طباعة باركود لصنف', en: 'Print item barcodes', icon: <Barcode />, perms: ['barcodes.print'] },
          { to: '/stocktakes', ar: 'تعديل وتسوية الجرد', en: 'Stock count & adjustment', icon: <ClipboardCheck />, perms: ['stocktake.count'] },
        ],
      },
      {
        ar: 'تقارير الأصناف و الفروع',
        en: 'Items — reports',
        items: [
          { to: '/inventory', ar: 'أرصده الأصناف فى الفروع', en: 'Stock by branch', icon: <Boxes />, perms: ['inventory.view'] },
          report('inventory.movements', 'تقرير حركة صنف', 'Item movements', ['inventory.view']),
          report('inventory.valuation', 'تقرير موقف الأصناف', 'Stock position (value)', ['inventory.view', 'products.view_cost']),
          report('inventory.losses', 'تقرير الهالك من الأصناف', 'Damaged & lost items', ['inventory.view']),
          report('inventory.lowStock', 'تقرير النواقص من الأصناف', 'Shortages', ['inventory.view']),
          report('inventory.slowMoving', 'أصناف راكدة', 'Slow-moving items', ['inventory.view']),
          report('inventory.expiring', 'تشغيلات قاربت على الانتهاء', 'Batches near expiry', ['inventory.view']),
        ],
      },
    ],
  },
  {
    key: 'purchasing',
    ar: 'المشتريات',
    en: 'Purchases',
    icon: <ShoppingBasket />,
    sections: [
      {
        ar: 'مدخلات قسم المشتريات',
        en: 'Purchases — entry',
        items: [
          { to: '/suppliers', ar: 'كارت الموردين', en: 'Suppliers', icon: <Truck />, perms: ['purchases.manage'] },
          { to: '/purchases/new', ar: 'إضافة فاتورة مشتريات', en: 'New purchase invoice', icon: <PackagePlus />, perms: ['purchases.manage'] },
          { to: '/purchases', ar: 'فواتير المشتريات والمرتجعات', en: 'Purchase invoices & returns', icon: <ReceiptText />, perms: ['purchases.manage'] },
        ],
      },
      {
        ar: 'تقارير المشتريات و الموردين',
        en: 'Purchases — reports',
        items: [
          report('purchasing.bySupplier', 'تقرير مشتريات/مرتجعات الموردين', 'Purchases & returns by supplier', ['suppliers.manage']),
          report('suppliers.balances', 'تقرير حركة الموردين', 'Supplier balances & movements', ['suppliers.manage']),
          report('suppliers.aging', 'أعمار ديون الموردين', 'Supplier debt aging', ['suppliers.manage']),
        ],
      },
    ],
  },
  {
    key: 'sales',
    ar: 'المبيعات',
    en: 'Sales',
    icon: <ShoppingCart />,
    sections: [
      {
        ar: 'مدخلات قسم المبيعات',
        en: 'Sales — entry',
        items: [
          { to: '/customers', ar: 'كارت العملاء', en: 'Customers', icon: <Contact />, perms: ['customers.manage'] },
          { to: '/pos', ar: 'إضافة فاتورة POS', en: 'POS invoice', icon: <ShoppingCart />, perms: ['sales.invoice.create'] },
          { to: '/returns', ar: 'اضافة مرتجع مبيعات', en: 'Sales returns', icon: <Undo2 />, perms: ['sales.invoice.view'] },
          { to: '/vouchers', ar: 'قسائم الشراء', en: 'Purchase vouchers', icon: <Ticket />, perms: ['sales.invoice.view'] },
          { to: '/invoices', ar: 'فواتير المبيعات', en: 'Sales invoices', icon: <FileText />, perms: ['sales.invoice.view'] },
        ],
      },
      {
        ar: 'تقارير المبيعات و العملاء',
        en: 'Sales — reports',
        items: [
          report('sales.byProduct', 'تقرير مبيعات أصناف', 'Sales by item'),
          report('sales.daily', 'تقرير المبيعات و الأرباح', 'Sales & profit by day'),
          report('sales.invoices', 'تقرير تفصيلى إجمالى الفواتير', 'Invoice register'),
          report('sales.returns', 'تقرير مرتجع المبيعات', 'Sales returns report'),
          report('sales.discounts', 'تقرير الخصومات', 'Discounts'),
          report('sales.byPaymentMethod', 'المقبوضات حسب طريقة الدفع', 'Receipts by payment method'),
          report('customers.top', 'أفضل العملاء', 'Top customers', ['customers.manage']),
          report('customers.inactive', 'عملاء انقطعوا عن الشراء', 'Lapsed customers', ['customers.manage']),
        ],
      },
    ],
  },
  {
    key: 'analysis',
    ar: 'تحليل المبيعات و العملاء',
    en: 'Sales analysis',
    icon: <PieChart />,
    sections: [
      {
        ar: '',
        en: '',
        items: [
          report('sales.byBrand', 'تحليل البراندات', 'By brand'),
          report('sales.byCategory', 'تحليل الفئات', 'By type'),
          report('shipping.byGovernorate', 'تحليل المحافظات', 'By governorate', ['shipping.manage']),
          report('sales.bySalesperson', 'تحليل الموظفين', 'By salesperson'),
          report('sales.byCashier', 'تحليل الكاشير', 'By cashier'),
          report('sales.byChannel', 'تحليل المحل والموقع', 'Shop vs website'),
          report('sales.byHour', 'تحليل ساعات اليوم', 'By hour of day'),
          report('sales.byWeekday', 'تحليل أيام الأسبوع', 'By weekday'),
          report('sales.periodCompare', 'مقارنة فترتين', 'Compare two periods'),
        ],
      },
    ],
  },
  {
    key: 'shipping',
    ar: 'الشحن',
    en: 'Shipping',
    icon: <Truck />,
    sections: [
      {
        ar: '',
        en: '',
        items: [
          { to: '/orders/new', ar: 'إضافة أوردر شحن', en: 'New shipping order', icon: <PackagePlus />, perms: ['shipping.manage'] },
          { to: '/orders', ar: 'أوردرات الشحن', en: 'Shipping orders', icon: <PackageCheck />, perms: ['shipping.manage'] },
          { to: '/carriers', ar: 'شركات الشحن', en: 'Carriers', icon: <Truck />, perms: ['shipping.manage'] },
          report('shipping.ordersByStatus', 'تقرير الأوردرات حسب الحالة', 'Orders by status', ['shipping.manage']),
          report('shipping.carriers', 'تقرير أرصدة شركات الشحن', 'Carrier balances', ['shipping.manage']),
        ],
      },
    ],
  },
  {
    key: 'finance',
    ar: 'الخزنة والحسابات',
    en: 'Cash & accounts',
    icon: <Landmark />,
    sections: [
      {
        ar: '',
        en: '',
        items: [
          { to: '/cash', ar: 'حركة الخزنة', en: 'Cash & accounts', icon: <Landmark />, perms: ['finance.accounts.manage'] },
          { to: '/expenses', ar: 'إضافة المصروفات', en: 'Expenses', icon: <Wallet />, perms: ['finance.expenses.create'] },
          { to: '/drawings', ar: 'السحب و الإيداع', en: 'Deposits & withdrawals', icon: <HandCoins />, perms: ['finance.accounts.manage'] },
          report('finance.expensesByCategory', 'تقارير المصروفات', 'Expenses report', ['finance.ledger.view']),
          { to: '/ledger', ar: 'الحسابات العامة', en: 'General ledger', icon: <BookOpen />, perms: ['finance.ledger.view'] },
          report('finance.incomeStatement', 'قائمة الدخل', 'Income statement', ['finance.ledger.view', 'reports.view_profit']),
        ],
      },
    ],
  },
  {
    key: 'hr',
    ar: 'إدارة الموظفين',
    en: 'Employees',
    icon: <IdCard />,
    sections: [
      {
        ar: '',
        en: '',
        items: [
          { to: '/employees', ar: 'إضافة موظف', en: 'Employees', icon: <UserPlus />, perms: ['hr.employees.manage'] },
          { to: '/attendance', ar: 'الحضور والانصراف', en: 'Attendance', icon: <CalendarCheck />, perms: ['hr.employees.manage'] },
          { to: '/payroll', ar: 'المرتبات', en: 'Payroll', icon: <Banknote />, perms: ['hr.payroll.manage'] },
          report('hr.advances', 'سلف الموظفين', 'Employee advances', ['hr.payroll.manage']),
          report('hr.payroll', 'تقارير الموظفين (المرتبات)', 'Payroll by employee', ['hr.payroll.manage']),
          report('hr.attendance', 'ملخص الحضور', 'Attendance summary', ['hr.employees.manage']),
          report('hr.leaveBalances', 'أرصدة الإجازات السنوية', 'Annual leave balances', ['hr.employees.manage']),
          report('hr.employeeExpenses', 'مصروفات على الموظفين', 'Expenses on employees', ['finance.expenses.approve']),
        ],
      },
    ],
  },
  {
    key: 'users',
    ar: 'إدارة المستخدمين',
    en: 'Users',
    icon: <Users />,
    sections: [
      {
        ar: '',
        en: '',
        items: [
          { to: '/users', ar: 'إضافة مستخدم', en: 'Users', icon: <UserPlus />, perms: ['users.manage'] },
          { to: '/roles', ar: 'مجموعات وصلاحيات', en: 'Roles & permissions', icon: <ShieldCheck />, perms: ['users.manage'] },
          { to: '/shifts', ar: 'تقفيل شيفت المستخدم', en: 'Close cashier shift', icon: <Clock />, perms: ['shifts.manage'] },
          report('finance.shifts', 'تقرير تقفيل شيفت المستخدم', 'Shift closing report', ['shifts.approve']),
          { to: '/audit', ar: 'سجل العمليات', en: 'Audit log', icon: <ScrollText />, perms: ['audit.view'] },
        ],
      },
    ],
  },
  {
    key: 'settings',
    ar: 'الإعدادات العامة',
    en: 'Settings',
    icon: <Settings />,
    sections: [
      {
        ar: '',
        en: '',
        items: [
          { to: '/backups', ar: 'نسخة إحتياطية', en: 'Backups', icon: <DatabaseBackup />, perms: ['backup.manage'] },
          { to: '/settings', ar: 'إعدادات السيستم', en: 'System settings', icon: <Settings />, perms: ['settings.manage'] },
          { to: '/qr', ar: 'مولد QR Code', en: 'QR codes', icon: <QrCode />, perms: ['settings.manage'] },
          { to: '/sync', ar: 'المزامنة مع الموقع', en: 'Website sync', icon: <RefreshCw />, perms: ['sync.manage'] },
        ],
      },
    ],
  },
];
