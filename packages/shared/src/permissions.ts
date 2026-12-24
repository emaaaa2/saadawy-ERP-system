/**
 * Permission catalog (R22). Enforced on the backend by guards; the frontend only uses it to hide controls.
 * Keys are stable identifiers stored in the database — never rename one, add a new key instead.
 */
export const PERMISSIONS = {
  // Catalog
  'products.view': { module: 'catalog', ar: 'عرض الأصناف', en: 'View products' },
  'products.create': { module: 'catalog', ar: 'إضافة الأصناف', en: 'Create products' },
  'products.update': { module: 'catalog', ar: 'تعديل الأصناف', en: 'Edit products' },
  'products.view_cost': { module: 'catalog', ar: 'عرض سعر الشراء', en: 'View purchase cost' },
  'products.change_price': { module: 'catalog', ar: 'تغيير الأسعار', en: 'Change prices' },
  'products.import_export': { module: 'catalog', ar: 'استيراد وتصدير الأصناف', en: 'Import/export products' },
  'barcodes.print': { module: 'catalog', ar: 'طباعة الباركود', en: 'Print barcodes' },
  // Sales
  'sales.invoice.create': { module: 'sales', ar: 'إنشاء الفواتير', en: 'Create invoices' },
  'sales.discount.apply': { module: 'sales', ar: 'تطبيق الخصومات', en: 'Apply discounts' },
  'sales.discount.override': { module: 'sales', ar: 'تجاوز الحد الأقصى للخصم', en: 'Exceed max discount' },
  'sales.invoice.view': { module: 'sales', ar: 'عرض الفواتير', en: 'View invoices' },
  // Admins only (owner's rule): not part of any other default role; it can be given to a role from the roles page.
  'sales.invoice.edit': { module: 'sales', ar: 'تعديل الفواتير بعد إصدارها', en: 'Edit issued invoices' },
  'sales.invoice.cancel': { module: 'sales', ar: 'إلغاء الفواتير', en: 'Cancel invoices' },
  'sales.return.create': { module: 'sales', ar: 'تنفيذ المرتجعات', en: 'Process returns' },
  'sales.voucher.manage': { module: 'sales', ar: 'إصدار وإلغاء قسائم الشراء', en: 'Issue & cancel purchase vouchers' },
  'shifts.manage': { module: 'sales', ar: 'فتح وإغلاق الورديات', en: 'Open/close shifts' },
  'shifts.approve': { module: 'sales', ar: 'اعتماد إغلاق الورديات', en: 'Approve shift closing' },
  // Inventory
  'inventory.view': { module: 'inventory', ar: 'عرض المخزون', en: 'View inventory' },
  'inventory.manage': { module: 'inventory', ar: 'إدارة المخزون والتسويات', en: 'Manage inventory' },
  'stocktake.count': { module: 'inventory', ar: 'تسجيل الجرد', en: 'Count stock' },
  'stocktake.approve': { module: 'inventory', ar: 'اعتماد الجرد', en: 'Approve stocktakes' },
  // Purchasing
  'purchases.manage': { module: 'purchasing', ar: 'إدارة المشتريات', en: 'Manage purchases' },
  'suppliers.manage': { module: 'purchasing', ar: 'إدارة الموردين', en: 'Manage suppliers' },
  // Customers & shipping
  'customers.manage': { module: 'customers', ar: 'إدارة العملاء', en: 'Manage customers' },
  'shipping.manage': { module: 'shipping', ar: 'إدارة الشحن والأوردرات', en: 'Manage shipping & orders' },
  // Finance
  'finance.accounts.manage': { module: 'finance', ar: 'إدارة الخزن', en: 'Manage cash accounts' },
  'finance.expenses.create': { module: 'finance', ar: 'تسجيل المصروفات', en: 'Record expenses' },
  'finance.expenses.approve': { module: 'finance', ar: 'اعتماد المصروفات', en: 'Approve expenses' },
  'finance.ledger.view': { module: 'finance', ar: 'عرض القيود والدفاتر', en: 'View ledger' },
  'finance.period.close': { module: 'finance', ar: 'إقفال الفترات المحاسبية', en: 'Close accounting periods' },
  'finance.period.reopen': { module: 'finance', ar: 'إعادة فتح فترة مقفولة', en: 'Reopen a closed period' },
  // HR
  'hr.employees.manage': { module: 'hr', ar: 'إدارة الموظفين', en: 'Manage employees' },
  'hr.payroll.manage': { module: 'hr', ar: 'إدارة المرتبات', en: 'Manage payroll' },
  // Reports
  'reports.view': { module: 'reports', ar: 'عرض التقارير', en: 'View reports' },
  'reports.view_profit': { module: 'reports', ar: 'عرض الأرباح', en: 'View profit' },
  'data.export': { module: 'reports', ar: 'تصدير البيانات', en: 'Export data' },
  // System
  'users.manage': { module: 'system', ar: 'إدارة المستخدمين والصلاحيات', en: 'Manage users & roles' },
  'settings.manage': { module: 'system', ar: 'تعديل الإعدادات', en: 'Edit settings' },
  'backup.manage': { module: 'system', ar: 'النسخ الاحتياطي والاستعادة', en: 'Backup & restore' },
  'audit.view': { module: 'system', ar: 'عرض سجل العمليات', en: 'View audit log' },
  'sync.manage': { module: 'system', ar: 'إدارة المزامنة والربط', en: 'Manage sync & integration' },
} as const satisfies Record<string, { module: string; ar: string; en: string }>;

export type PermissionKey = keyof typeof PERMISSIONS;
export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as PermissionKey[];

const byPrefix = (...prefixes: string[]) =>
  ALL_PERMISSIONS.filter((k) => prefixes.some((p) => k.startsWith(p)));

/** Initial system roles (R22). Owners can edit these and create new roles from the UI. */
export const DEFAULT_ROLES: Record<
  string,
  { ar: string; en: string; permissions: PermissionKey[]; maxDiscountPercent?: string }
> = {
  SUPER_ADMIN: { ar: 'مدير النظام', en: 'Super Admin', permissions: ALL_PERMISSIONS },
  OWNER: { ar: 'المالك', en: 'Owner', permissions: ALL_PERMISSIONS.filter((k) => k !== 'backup.manage') },
  BRANCH_MANAGER: {
    ar: 'مدير الفرع',
    en: 'Branch Manager',
    permissions: [
      ...byPrefix('products.', 'barcodes.', 'sales.', 'shifts.', 'inventory.', 'stocktake.', 'customers.', 'shipping.').filter((k) => k !== 'sales.invoice.edit'),
      'finance.expenses.create',
      'reports.view',
      'reports.view_profit',
      'data.export',
    ],
  },
  CASHIER: {
    ar: 'كاشير',
    en: 'Cashier',
    permissions: ['products.view', 'sales.invoice.create', 'sales.invoice.view', 'sales.discount.apply', 'shifts.manage', 'customers.manage'],
  },
  ACCOUNTANT: {
    ar: 'محاسب',
    en: 'Accountant',
    permissions: [
      // Accountants close months; reopening a closed month stays with the owner.
      ...byPrefix('finance.', 'reports.').filter((k) => k !== 'finance.period.reopen'),
      'sales.invoice.view',
      'products.view',
      'products.view_cost',
      'suppliers.manage',
      'shifts.approve',
      'data.export',
    ],
  },
  INVENTORY_MANAGER: {
    ar: 'مسؤول المخزون',
    en: 'Inventory Manager',
    permissions: [...byPrefix('products.', 'barcodes.', 'inventory.', 'stocktake.'), 'reports.view'],
  },
  PURCHASING_OFFICER: {
    ar: 'مسؤول المشتريات',
    en: 'Purchasing Officer',
    permissions: ['products.view', 'products.view_cost', 'inventory.view', 'purchases.manage', 'suppliers.manage'],
  },
  SHIPPING_OFFICER: {
    ar: 'مسؤول الشحن',
    en: 'Shipping Officer',
    permissions: ['products.view', 'inventory.view', 'customers.manage', 'shipping.manage', 'sales.invoice.view'],
  },
  HR_OFFICER: {
    ar: 'مسؤول الموارد البشرية',
    en: 'HR Officer',
    permissions: ['hr.employees.manage', 'hr.payroll.manage'],
  },
};
