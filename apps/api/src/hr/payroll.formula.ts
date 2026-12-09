import { PayrollAdjustmentType } from '@prisma/client';
import { dec, DecimalInput, money, sum } from '@saadawy/shared';
type Decimal = ReturnType<typeof dec>;
import type { SettingValue } from '../settings/settings.service';

export type PayrollRules = SettingValue<'payroll.rules'>;

/** Adjustment types paid on top of the salary; everything else is taken off it. */
export const ADDITION_TYPES: PayrollAdjustmentType[] = ['ALLOWANCE', 'BONUS', 'COMMISSION', 'OVERTIME', 'OTHER_ADDITION'];
export const isAddition = (t: PayrollAdjustmentType) => ADDITION_TYPES.includes(t);

export interface PayrollInput {
  baseSalary: DecimalInput;
  /** Days of the month the employee was employed, on the daysPerMonth basis (hired mid-month → fewer). */
  employedDays: number;
  dailyHours?: DecimalInput | null; // employee override
  monthlyLeaveDays?: number | null; // employee override
  commissionPercent?: DecimalInput | null;
  attendance: { absentDays: number; leaveDays: number; lateMinutes: number[]; overtimeMinutes: number };
  /** Net sales credited to the employee as salesperson this month (after returns, without shipping). */
  salesNet: DecimalInput;
  adjustments: { id: string; type: PayrollAdjustmentType; amount: DecimalInput; reason?: string | null }[];
}

export interface PayrollItem {
  key: string; // base | absence | late | overtime | excessLeave | commission | adjustment
  kind: 'ADD' | 'DED';
  amount: string;
  /** What the amount was worked out from, so a payslip can explain it. */
  detail?: Record<string, string | number>;
  adjustmentId?: string;
  adjustmentType?: PayrollAdjustmentType;
}

export interface PayrollResult {
  rates: { daily: string; hourly: string; minute: string };
  baseSalary: string;
  additions: string;
  deductions: string;
  advances: string;
  netPay: string;
  items: PayrollItem[];
}

/**
 * One employee's pay for one month (R21, D17). Every rule is applied only when enabled in the settings;
 * each component is rounded to piastres on its own so the payslip adds up exactly.
 */
export function computePay(rules: PayrollRules, input: PayrollInput): PayrollResult {
  const salary = dec(input.baseSalary);
  const daily = salary.div(rules.daysPerMonth);
  const hours = dec(input.dailyHours ?? rules.dailyHours);
  const hourly = daily.div(hours);
  const minute = hourly.div(60);
  const employed = Math.max(0, Math.min(rules.daysPerMonth, input.employedDays));
  const base = employed >= rules.daysPerMonth ? money(salary) : money(daily.times(employed));

  const items: PayrollItem[] = [];
  const add = (item: Omit<PayrollItem, 'amount'> & { amount: Decimal }) => {
    if (item.amount.gt(0)) items.push({ ...item, amount: item.amount.toFixed(2) });
  };

  const { absentDays, leaveDays, lateMinutes, overtimeMinutes } = input.attendance;
  if (rules.absence.enabled && absentDays > 0) {
    add({ key: 'absence', kind: 'DED', amount: money(daily.times(absentDays).times(rules.absence.days)), detail: { days: absentDays, factor: rules.absence.days } });
  }
  if (rules.late.enabled) {
    const counted = lateMinutes.reduce((s, m) => s + Math.max(0, m - rules.late.graceMinutes), 0);
    if (counted > 0) add({ key: 'late', kind: 'DED', amount: money(minute.times(counted).times(rules.late.multiplier)), detail: { minutes: counted, grace: rules.late.graceMinutes, factor: rules.late.multiplier } });
  }
  if (rules.overtime.enabled && overtimeMinutes > 0) {
    add({ key: 'overtime', kind: 'ADD', amount: money(minute.times(overtimeMinutes).times(rules.overtime.multiplier)), detail: { minutes: overtimeMinutes, factor: rules.overtime.multiplier } });
  }
  const allowance = input.monthlyLeaveDays ?? rules.monthlyLeaveDays;
  if (rules.excessLeave.enabled && leaveDays > allowance) {
    add({ key: 'excessLeave', kind: 'DED', amount: money(daily.times(leaveDays - allowance)), detail: { days: leaveDays - allowance, allowance } });
  }
  const percent = dec(input.commissionPercent ?? 0);
  const sales = dec(input.salesNet);
  if (rules.commission.enabled && percent.gt(0) && sales.gt(0)) {
    add({ key: 'commission', kind: 'ADD', amount: money(sales.times(percent).div(100)), detail: { sales: money(sales).toFixed(2), percent: percent.toString() } });
  }
  for (const a of input.adjustments) {
    add({ key: 'adjustment', kind: isAddition(a.type) ? 'ADD' : 'DED', amount: money(a.amount), adjustmentId: a.id, adjustmentType: a.type, ...(a.reason ? { detail: { reason: a.reason } } : {}) });
  }

  const additions = sum(items.filter((i) => i.kind === 'ADD').map((i) => i.amount));
  const deductions = sum(items.filter((i) => i.kind === 'DED').map((i) => i.amount));
  const advances = sum(items.filter((i) => i.adjustmentType === 'ADVANCE').map((i) => i.amount));
  return {
    rates: { daily: money(daily).toFixed(2), hourly: money(hourly).toFixed(2), minute: minute.toDecimalPlaces(4).toFixed(4) },
    baseSalary: base.toFixed(2),
    additions: additions.toFixed(2),
    deductions: deductions.toFixed(2),
    advances: advances.toFixed(2),
    netPay: base.plus(additions).minus(deductions).toFixed(2),
    items: [{ key: 'base', kind: 'ADD', amount: base.toFixed(2), detail: { days: employed, of: rules.daysPerMonth } }, ...items],
  };
}

/** First and last day of a "YYYY-MM" month as UTC dates (the DB stores @db.Date). */
export function monthRange(month: string) {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const start = new Date(Date.UTC(y, m - 1, 1));
  const end = new Date(Date.UTC(y, m, 0));
  return { start, end, days: end.getUTCDate() };
}

/** Days employed in the month on the daysPerMonth basis: a full month counts as daysPerMonth. */
export function employedDays(hireDate: Date, month: string, daysPerMonth: number) {
  const { start, end, days } = monthRange(month);
  if (hireDate > end) return 0;
  if (hireDate <= start) return daysPerMonth;
  const calendar = days - hireDate.getUTCDate() + 1;
  return Math.min(daysPerMonth, Math.round((calendar * daysPerMonth) / days));
}
