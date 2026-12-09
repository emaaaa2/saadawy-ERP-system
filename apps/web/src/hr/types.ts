import { useQuery } from '@tanstack/react-query';
import { api } from '@/api';

export type EmployeeStatus = 'ACTIVE' | 'ON_LEAVE' | 'SUSPENDED' | 'TERMINATED';
export type AttendanceStatus = 'PRESENT' | 'ABSENT' | 'LEAVE' | 'HOLIDAY' | 'ANNUAL_LEAVE';
export type RunStatus = 'DRAFT' | 'APPROVED' | 'PAID';
export type AdjustmentType = 'ALLOWANCE' | 'BONUS' | 'COMMISSION' | 'OVERTIME' | 'OTHER_ADDITION' | 'PENALTY' | 'DEDUCTION' | 'ADVANCE';
export const ADDITION_TYPES: AdjustmentType[] = ['ALLOWANCE', 'BONUS', 'COMMISSION', 'OVERTIME', 'OTHER_ADDITION'];
export const ADJUSTMENT_TYPES: AdjustmentType[] = [...ADDITION_TYPES, 'PENALTY', 'DEDUCTION', 'ADVANCE'];

export interface Employee {
  id: string;
  code: number;
  name: string;
  phone: string | null;
  address: string | null;
  jobTitle: string | null;
  branchId: string;
  hireDate: string;
  baseSalary: string | null; // null when the viewer has no payroll rights
  dailyHours: string | null;
  monthlyLeaveDays: number | null;
  annualLeaveDays: number | null;
  commissionPercent: string | null;
  status: EmployeeStatus;
  notes: string | null;
  branch: { code: string; nameAr: string };
  user: { id: string; username: string; displayName?: string } | null;
}

export interface AttendanceRecord {
  id: string;
  employeeId: string;
  workDate: string;
  checkIn: string | null;
  checkOut: string | null;
  status: AttendanceStatus;
  lateMinutes: number;
  overtimeMinutes: number;
  source: string;
  note: string | null;
}

export interface Adjustment {
  id: string;
  employeeId: string;
  type: AdjustmentType;
  amount: string;
  effectiveMonth: string;
  reason: string | null;
  accountId: string | null;
  payrollLineId: string | null;
  createdAt: string;
  employee: { code: number; name: string };
  run?: { id: string; number: string; status: RunStatus } | null;
}

export interface PayrollItem {
  key: 'base' | 'absence' | 'late' | 'overtime' | 'excessLeave' | 'commission' | 'adjustment';
  kind: 'ADD' | 'DED';
  amount: string;
  detail?: Record<string, string | number>;
  adjustmentId?: string;
  adjustmentType?: AdjustmentType;
}
export interface Breakdown {
  rates: { daily: string; hourly: string; minute: string };
  items: PayrollItem[];
  advances: string;
  attendance: { present: number; absent: number; leave: number; holiday: number; annualLeave?: number };
  salary: string;
}

export interface PayrollLine {
  id: string;
  employeeId: string;
  baseSalary: string;
  additions: string;
  deductions: string;
  netPay: string;
  breakdown: Breakdown;
  paidAt: string | null;
  paidFromAccountName: string | null;
  employee: { id: string; code: number; name: string; jobTitle: string | null };
}

export interface PayrollRunSummary {
  id: string;
  number: string;
  month: string;
  status: RunStatus;
  branch: { code: string; nameAr: string };
  employees: number;
  netTotal: string;
  paidTotal: string;
  createdAt: string;
}

export interface PayrollRun extends Omit<PayrollRunSummary, 'employees' | 'netTotal' | 'paidTotal'> {
  branchId: string;
  stale: boolean;
  approvedAt: string | null;
  paidAt: string | null;
  createdByName: string | null;
  approvedByName: string | null;
  totals: { base: string; additions: string; deductions: string; net: string; paid: string };
  lines: PayrollLine[];
}

export interface PayrollRules {
  daysPerMonth: number;
  dailyHours: number;
  monthlyLeaveDays: number;
  annualLeaveDays: number;
  workStart: string;
  absence: { enabled: boolean; days: number };
  late: { enabled: boolean; graceMinutes: number; multiplier: number };
  overtime: { enabled: boolean; multiplier: number };
  excessLeave: { enabled: boolean };
  commission: { enabled: boolean };
}

export const employeeTone: Record<EmployeeStatus, 'success' | 'warning' | 'danger' | 'muted'> = { ACTIVE: 'success', ON_LEAVE: 'warning', SUSPENDED: 'danger', TERMINATED: 'muted' };
export const runTone: Record<RunStatus, 'warning' | 'default' | 'success'> = { DRAFT: 'warning', APPROVED: 'default', PAID: 'success' };
export const attendanceTone: Record<AttendanceStatus, 'success' | 'danger' | 'warning' | 'muted'> = { PRESENT: 'success', ABSENT: 'danger', LEAVE: 'warning', HOLIDAY: 'muted', ANNUAL_LEAVE: 'success' };

/** Today / this month in Cairo. */
export const cairoToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
export const thisMonth = () => cairoToday().slice(0, 7);
export const previousMonth = () => {
  const [y, m] = thisMonth().split('-').map(Number) as [number, number];
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
};
/** "2026-11" → "نوفمبر 2026". */
export const monthLabel = (month: string, locale: string) => {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString(locale === 'en' ? 'en-GB' : 'ar-EG', { month: 'long', year: 'numeric', timeZone: 'UTC' });
};

export const usePayrollRules = () =>
  useQuery({ queryKey: ['settings', 'payroll.rules'], queryFn: ({ signal }) => api.get<{ value: PayrollRules }>('/settings/payroll.rules', signal).then((r) => r.value) });

export const useEmployees = (params = 'status=CURRENT') =>
  useQuery({ queryKey: ['employees', params], queryFn: ({ signal }) => api.get<Employee[]>(`/employees?${params}`, signal) });

/** Multipart upload with the CSRF header. */
export async function uploadFile<T>(path: string, file: File): Promise<T> {
  const { ApiError } = await import('@/api');
  const fd = new FormData();
  fd.append('file', file);
  const csrf = document.cookie.split('; ').find((c) => c.startsWith('csrf='))?.slice(5) ?? '';
  const res = await fetch(`/api/v1${path}`, { method: 'POST', body: fd, credentials: 'include', headers: { 'X-CSRF-Token': decodeURIComponent(csrf) } });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, body?.error?.code ?? 'HTTP_ERROR', body?.error?.message ?? res.statusText, body?.error?.details);
  return body as T;
}
