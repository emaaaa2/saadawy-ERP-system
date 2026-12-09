import type { PermissionKey } from '@saadawy/shared';
import { z } from 'zod';

/**
 * The alert types: the 14 of R25 plus the two website-sync alerts of phase 16 and the backup alert of phase 17. Each one names who may receive it (a permission, so an alert never reaches someone who
 * could not open its subject), who receives it by default (roles — editable per type in the rules screen) and its
 * thresholds. "state" alerts are derived from the current data by the scanner and close themselves when the condition
 * clears; "event" alerts are raised by the action that caused them. Either way one subject = one notification row:
 * a repeat updates the row (occurrences + 1) instead of adding another.
 */
export interface NotificationTypeDef {
  type: string;
  kind: 'state' | 'event';
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
  ar: string;
  en: string;
  descAr: string;
  descEn: string;
  /** A recipient must hold at least one of these. */
  permissions: PermissionKey[];
  defaultRoles: string[];
  config: z.ZodType<Record<string, number>>;
  defaultConfig: Record<string, number>;
  /** Labels for the threshold inputs in the rules screen. */
  configLabels?: Record<string, { ar: string; en: string; min: number; max: number }>;
}

const none = z.object({}).strict() as unknown as z.ZodType<Record<string, number>>;
const ADMIN = ['SUPER_ADMIN', 'OWNER'];

export const NOTIFICATION_TYPES: NotificationTypeDef[] = [
  {
    type: 'LOW_STOCK',
    kind: 'state',
    severity: 'WARNING',
    ar: 'مخزون تحت حد الطلب',
    en: 'Stock below reorder level',
    descAr: 'المتاح للبيع من الصنف في الفرع وصل لحد الطلب المسجل في الصنف أو أقل',
    descEn: 'Sellable quantity in a branch is at or below the product reorder level',
    permissions: ['inventory.view'],
    defaultRoles: [...ADMIN, 'BRANCH_MANAGER', 'INVENTORY_MANAGER', 'PURCHASING_OFFICER'],
    config: none,
    defaultConfig: {},
  },
  {
    type: 'OUT_OF_STOCK',
    kind: 'state',
    severity: 'CRITICAL',
    ar: 'نفد المخزون',
    en: 'Out of stock',
    descAr: 'صنف له حد طلب لم يعد منه أي قطعة متاحة للبيع في الفرع',
    descEn: 'A product with a reorder level has nothing left to sell in a branch',
    permissions: ['inventory.view'],
    defaultRoles: [...ADMIN, 'BRANCH_MANAGER', 'INVENTORY_MANAGER', 'PURCHASING_OFFICER'],
    config: none,
    defaultConfig: {},
  },
  {
    type: 'EXPIRY_SOON',
    kind: 'state',
    severity: 'WARNING',
    ar: 'صلاحية قاربت على الانتهاء',
    en: 'Batch nearing expiry',
    descAr: 'تشغيلة فيها رصيد للبيع وتنتهي خلال مدة تحذير الصلاحية (إعدادات الأصناف)',
    descEn: 'A batch with sellable stock expires within the expiry warning period (product settings)',
    permissions: ['inventory.view'],
    defaultRoles: [...ADMIN, 'BRANCH_MANAGER', 'INVENTORY_MANAGER'],
    config: none,
    defaultConfig: {},
  },
  {
    type: 'EXPIRED_STOCK',
    kind: 'state',
    severity: 'CRITICAL',
    ar: 'بضاعة منتهية الصلاحية في مخزن البيع',
    en: 'Expired stock still sellable',
    descAr: 'تشغيلة انتهت صلاحيتها وما زال منها رصيد في مخزن البيع — انقلها لمخزن المنتهي',
    descEn: 'An expired batch still has stock in a sellable location — move it to the expired store',
    permissions: ['inventory.view'],
    defaultRoles: [...ADMIN, 'BRANCH_MANAGER', 'INVENTORY_MANAGER'],
    config: none,
    defaultConfig: {},
  },
  {
    type: 'NEW_ORDER',
    kind: 'state',
    severity: 'INFO',
    ar: 'أوردر جديد بانتظار التأكيد',
    en: 'New order awaiting confirmation',
    descAr: 'أوردر حالته "جديد"، أو أوردر موقع اتحجز تلقائيًا ولسه محدش بدأ يجهزه — يختفي لما يبدأ تجهيزه أو يتلغي',
    descEn: 'An order in "New" status, or a website order reserved automatically that nobody started preparing yet — clears once handled',
    permissions: ['shipping.manage'],
    defaultRoles: [...ADMIN, 'BRANCH_MANAGER', 'SHIPPING_OFFICER'],
    config: none,
    defaultConfig: {},
  },
  {
    type: 'ORDER_FAILED',
    kind: 'event',
    severity: 'WARNING',
    ar: 'أوردر مرفوض أو مرتجع',
    en: 'Order rejected or returned',
    descAr: 'العميل رفض الاستلام أو رجعت الشحنة للمحل',
    descEn: 'The customer refused delivery or the parcel came back',
    permissions: ['shipping.manage'],
    defaultRoles: [...ADMIN, 'BRANCH_MANAGER', 'SHIPPING_OFFICER'],
    config: none,
    defaultConfig: {},
  },
  {
    type: 'COD_OVERDUE',
    kind: 'state',
    severity: 'WARNING',
    ar: 'تحصيل متأخر عند شركة الشحن',
    en: 'COD overdue at a carrier',
    descAr: 'أوردرات اتسلمت وفلوسها لسه عند شركة الشحن بعد عدد الأيام المحدد',
    descEn: 'Delivered orders whose cash is still with the carrier after the set number of days',
    permissions: ['shipping.manage', 'finance.accounts.manage'],
    defaultRoles: [...ADMIN, 'ACCOUNTANT', 'SHIPPING_OFFICER'],
    config: z.object({ days: z.number().int().min(1).max(90) }),
    defaultConfig: { days: 7 },
    configLabels: { days: { ar: 'بعد كم يوم من التسليم', en: 'Days after delivery', min: 1, max: 90 } },
  },
  {
    type: 'SHIFT_VARIANCE',
    kind: 'state',
    severity: 'WARNING',
    ar: 'عجز أو زيادة في وردية',
    en: 'Shift cash variance',
    descAr: 'وردية اتقفلت بفرق في النقدية أكبر من الحد — يختفي عند اعتمادها',
    descEn: 'A shift closed with a cash difference above the limit — clears once approved',
    permissions: ['shifts.approve'],
    defaultRoles: [...ADMIN, 'ACCOUNTANT', 'BRANCH_MANAGER'],
    config: z.object({ threshold: z.number().min(0).max(100000) }),
    defaultConfig: { threshold: 0 },
    configLabels: { threshold: { ar: 'تجاهل الفرق حتى (ج.م)', en: 'Ignore differences up to (EGP)', min: 0, max: 100000 } },
  },
  {
    type: 'SHIFT_OPEN_LONG',
    kind: 'state',
    severity: 'WARNING',
    ar: 'وردية مفتوحة لفترة طويلة',
    en: 'Shift open too long',
    descAr: 'وردية لم تُقفل بعد عدد الساعات المحدد (غالبًا نسي الكاشير يقفلها)',
    descEn: 'A shift still open after the set number of hours (often forgotten at closing)',
    permissions: ['shifts.approve'],
    defaultRoles: [...ADMIN, 'ACCOUNTANT', 'BRANCH_MANAGER'],
    config: z.object({ hours: z.number().int().min(1).max(72) }),
    defaultConfig: { hours: 14 },
    configLabels: { hours: { ar: 'بعد كم ساعة', en: 'After hours', min: 1, max: 72 } },
  },
  {
    type: 'EXPENSE_PENDING',
    kind: 'state',
    severity: 'INFO',
    ar: 'مصروف بانتظار الاعتماد',
    en: 'Expense awaiting approval',
    descAr: 'مصروف مسجل ولم يُعتمد أو يُرفض بعد',
    descEn: 'A recorded expense not yet approved or rejected',
    permissions: ['finance.expenses.approve'],
    defaultRoles: [...ADMIN, 'ACCOUNTANT'],
    config: z.object({ minAmount: z.number().min(0).max(10000000) }),
    defaultConfig: { minAmount: 0 },
    configLabels: { minAmount: { ar: 'فقط المصروفات من مبلغ (ج.م)', en: 'Only expenses from (EGP)', min: 0, max: 10000000 } },
  },
  {
    type: 'SUPPLIER_DUE',
    kind: 'state',
    severity: 'WARNING',
    ar: 'استحقاق مورد',
    en: 'Supplier payment due',
    descAr: 'فاتورة شراء عليها رصيد وتاريخ استحقاقها قرب أو فات',
    descEn: 'A purchase invoice with a balance that is due soon or overdue',
    permissions: ['suppliers.manage', 'purchases.manage'],
    defaultRoles: [...ADMIN, 'ACCOUNTANT', 'PURCHASING_OFFICER'],
    config: z.object({ daysBefore: z.number().int().min(0).max(60) }),
    defaultConfig: { daysBefore: 3 },
    configLabels: { daysBefore: { ar: 'قبل الاستحقاق بكم يوم', en: 'Days before due date', min: 0, max: 60 } },
  },
  {
    type: 'PAYROLL_UNPAID',
    kind: 'state',
    severity: 'INFO',
    ar: 'مرتبات معتمدة لم تُصرف',
    en: 'Approved payroll not paid',
    descAr: 'مسير مرتبات اتعتمد وفيه موظفين لسه ما قبضوش',
    descEn: 'An approved payroll run with employees not yet paid',
    permissions: ['hr.payroll.manage'],
    defaultRoles: [...ADMIN, 'HR_OFFICER'],
    config: none,
    defaultConfig: {},
  },
  {
    type: 'DISCOUNT_OVERRIDE',
    kind: 'event',
    severity: 'INFO',
    ar: 'موافقة مشرف على تجاوز الخصم',
    en: 'Discount limit overridden',
    descAr: 'مشرف وافق على خصم أكبر من المسموح — تنبيه واحد لكل مشرف في اليوم بعدد المرات',
    descEn: 'A supervisor approved a discount above the limit — one alert per supervisor per day with a count',
    permissions: ['audit.view'],
    defaultRoles: ADMIN,
    config: none,
    defaultConfig: {},
  },
  {
    type: 'ACCOUNT_LOCKED',
    kind: 'event',
    severity: 'CRITICAL',
    ar: 'حساب اتقفل بسبب محاولات دخول خاطئة',
    en: 'Account locked after failed logins',
    descAr: 'محاولات دخول خاطئة متكررة على حساب مستخدم',
    descEn: 'Repeated wrong passwords on a user account',
    permissions: ['users.manage'],
    defaultRoles: ADMIN,
    config: none,
    defaultConfig: {},
  },
  {
    type: 'SYNC_FAILED',
    kind: 'state',
    severity: 'CRITICAL',
    ar: 'مشكلة في المزامنة مع الموقع',
    en: 'Website sync problem',
    descAr: 'تحديثات متوقفة بعد محاولات كتير، أو الموقع مش متصل بقاله فترة وفيه تحديثات مستنية',
    descEn: 'Updates stopped after many attempts, or the website has been unreachable for a while with updates waiting',
    permissions: ['sync.manage'],
    defaultRoles: ADMIN,
    config: z.object({ offlineMinutes: z.number().int().min(5).max(1440) }),
    defaultConfig: { offlineMinutes: 30 },
    configLabels: { offlineMinutes: { ar: 'نبّه لو الموقع مش متصل بقاله (دقيقة)', en: 'Alert when offline for (minutes)', min: 5, max: 1440 } },
  },
  {
    type: 'SYNC_CONFLICT',
    kind: 'state',
    severity: 'CRITICAL',
    ar: 'تعارض في أوردر من الموقع',
    en: 'Website order conflict',
    descAr: 'أوردر موقع مالقاش رصيد (المحل باعه الأول) أو فيه صنف مش معروف — محتاج قرار',
    descEn: 'A website order found no stock (the shop sold it first) or has an unknown item — needs a decision',
    permissions: ['shipping.manage', 'sync.manage'],
    defaultRoles: [...ADMIN, 'BRANCH_MANAGER', 'SHIPPING_OFFICER'],
    config: none,
    defaultConfig: {},
  },
  {
    type: 'BACKUP_FAILED',
    kind: 'state',
    severity: 'CRITICAL',
    ar: 'مشكلة في النسخ الاحتياطي',
    en: 'Backup problem',
    descAr: 'آخر نسخة فشلت، أو مفيش نسخة ناجحة من فترة، أو النسخة ما اتنسختش على الجهاز التاني/السحابة، أو اختبار الاستعادة فشل',
    descEn: 'The last backup failed, no successful backup for a while, a copy to the second device/cloud failed, or a restore test failed',
    permissions: ['backup.manage', 'settings.manage'],
    defaultRoles: ADMIN,
    config: z.object({ maxAgeHours: z.number().int().min(1).max(168) }),
    defaultConfig: { maxAgeHours: 3 },
    configLabels: { maxAgeHours: { ar: 'نبّه لو مفيش نسخة ناجحة من (ساعة)', en: 'Alert when no successful backup for (hours)', min: 1, max: 168 } },
  },
];

export const TYPE_BY_KEY = new Map(NOTIFICATION_TYPES.map((t) => [t.type, t]));
export type NotificationType = (typeof NOTIFICATION_TYPES)[number]['type'];
