import { describe, expect, it } from 'vitest';
import { SETTINGS } from '../settings/settings.service';
import { computePay, employedDays, PayrollInput, PayrollRules } from './payroll.formula';

const defaults = SETTINGS['payroll.rules'].default as PayrollRules;
const on: PayrollRules = {
  ...defaults,
  absence: { enabled: true, days: 1 },
  late: { enabled: true, graceMinutes: 15, multiplier: 1 },
  overtime: { enabled: true, multiplier: 1.5 },
  excessLeave: { enabled: true },
  commission: { enabled: true },
};
const input = (over: Partial<PayrollInput> = {}): PayrollInput => ({
  baseSalary: '6000',
  employedDays: 30,
  attendance: { absentDays: 2, leaveDays: 6, lateMinutes: [10, 45, 75], overtimeMinutes: 120 },
  salesNet: '20000',
  commissionPercent: '1',
  adjustments: [],
  ...over,
});
const item = (r: ReturnType<typeof computePay>, key: string) => r.items.find((i) => i.key === key)?.amount;

describe('payroll formulas (D17)', () => {
  it('daily = salary ÷ 30, hourly = daily ÷ 12', () => {
    const r = computePay(defaults, input());
    expect(r.rates).toEqual({ daily: '200.00', hourly: '16.67', minute: '0.2778' });
  });

  it('with every rule off (the default) pays exactly the salary plus manual adjustments', () => {
    const r = computePay(defaults, input({ adjustments: [{ id: 'a', type: 'BONUS', amount: '250' }, { id: 'b', type: 'PENALTY', amount: '100' }, { id: 'c', type: 'ADVANCE', amount: '500' }] }));
    expect(r.items.map((i) => i.key)).toEqual(['base', 'adjustment', 'adjustment', 'adjustment']);
    expect(r).toMatchObject({ baseSalary: '6000.00', additions: '250.00', deductions: '600.00', advances: '500.00', netPay: '5650.00' });
  });

  it('applies each enabled rule from the settings', () => {
    const r = computePay(on, input());
    expect(item(r, 'absence')).toBe('400.00'); // 2 days × 200
    // late beyond 15 min grace: 0 + 30 + 60 = 90 min × (200/12/60)
    expect(item(r, 'late')).toBe('25.00');
    // 120 min × 0.27778 × 1.5
    expect(item(r, 'overtime')).toBe('50.00');
    expect(item(r, 'excessLeave')).toBe('400.00'); // 6 − 4 allowed = 2 days
    expect(item(r, 'commission')).toBe('200.00'); // 1% of 20,000
    expect(r).toMatchObject({ additions: '250.00', deductions: '825.00', netPay: '5425.00' });
  });

  it('employee overrides beat the defaults (hours, leave allowance)', () => {
    const r = computePay(on, input({ dailyHours: '8', monthlyLeaveDays: 6 }));
    expect(r.rates.hourly).toBe('25.00');
    expect(item(r, 'late')).toBe('37.50'); // 90 min × 25/60
    expect(item(r, 'excessLeave')).toBeUndefined();
  });

  it('changing a setting changes the result (multipliers, absence factor, grace)', () => {
    const r = computePay({ ...on, absence: { enabled: true, days: 2 }, late: { enabled: true, graceMinutes: 0, multiplier: 2 }, overtime: { enabled: true, multiplier: 1 } }, input());
    expect(item(r, 'absence')).toBe('800.00');
    expect(item(r, 'late')).toBe('72.22'); // 130 min × 0.27778 × 2
    expect(item(r, 'overtime')).toBe('33.33');
  });

  it('prorates a mid-month hire and skips a future hire', () => {
    expect(employedDays(new Date('2026-11-01'), '2026-12', 30)).toBe(30);
    expect(employedDays(new Date('2026-12-17'), '2026-12', 30)).toBe(15); // 15 of 31 calendar days → 15 of 30
    expect(employedDays(new Date('2027-01-01'), '2026-12', 30)).toBe(0);
    const r = computePay(defaults, input({ employedDays: 15 }));
    expect(r.baseSalary).toBe('3000.00');
  });

  it('net = base + additions − deductions, even when deductions exceed pay', () => {
    const r = computePay(defaults, input({ adjustments: [{ id: 'x', type: 'ADVANCE', amount: '7000' }] }));
    expect(r.netPay).toBe('-1000.00');
  });
});
