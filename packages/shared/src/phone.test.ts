import { describe, expect, it } from 'vitest';
import { formatEgyptPhone, normalizeEgyptPhone } from './phone';
import { ALL_PERMISSIONS, DEFAULT_ROLES } from './permissions';

describe('normalizeEgyptPhone', () => {
  it.each([
    ['01012345678', '201012345678'],
    ['+20 101 234 5678', '201012345678'],
    ['00201012345678', '201012345678'],
    ['201012345678', '201012345678'],
    ['٠١٠١٢٣٤٥٦٧٨', '201012345678'],
    ['0155-123-4567', '201551234567'],
  ])('%s → %s', (input, expected) => {
    expect(normalizeEgyptPhone(input)).toBe(expected);
  });
  it('rejects garbage', () => {
    expect(normalizeEgyptPhone('123')).toBeNull();
    expect(normalizeEgyptPhone('')).toBeNull();
    expect(normalizeEgyptPhone('01312345678')).toBeNull();
  });
  it('formats for display', () => {
    expect(formatEgyptPhone('201012345678')).toBe('01012345678');
  });
});

describe('default roles', () => {
  it('only reference known permissions', () => {
    for (const role of Object.values(DEFAULT_ROLES)) {
      for (const p of role.permissions) expect(ALL_PERMISSIONS).toContain(p);
    }
  });
  it('cashiers cannot see cost or exceed discounts', () => {
    expect(DEFAULT_ROLES.CASHIER!.permissions).not.toContain('products.view_cost');
    expect(DEFAULT_ROLES.CASHIER!.permissions).not.toContain('sales.discount.override');
  });
});
