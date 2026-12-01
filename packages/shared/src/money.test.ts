import { describe, expect, it } from 'vitest';
import {
  allocateProportionally,
  computeInvoice,
  movingAverageCost,
  priceFromProfit,
  profitFromPrice,
  resolveDiscount,
  settlePayments,
  sum,
} from './money';

const s = (d: { toFixed: (n: number) => string }) => d.toFixed(2);

describe('resolveDiscount', () => {
  it('handles percent and amount', () => {
    expect(s(resolveDiscount('300', { type: 'PERCENT', value: '10' }))).toBe('30.00');
    expect(s(resolveDiscount('300', { type: 'AMOUNT', value: '25.5' }))).toBe('25.50');
    expect(s(resolveDiscount('300', null))).toBe('0.00');
  });
  it('rejects invalid discounts', () => {
    expect(() => resolveDiscount('100', { type: 'PERCENT', value: '101' })).toThrow();
    expect(() => resolveDiscount('100', { type: 'AMOUNT', value: '100.01' })).toThrow();
    expect(() => resolveDiscount('100', { type: 'AMOUNT', value: '-1' })).toThrow();
  });
});

describe('allocateProportionally (D14)', () => {
  it('always sums exactly to the discount', () => {
    const r = allocateProportionally(
      [
        { key: 'a', amount: '33.33' },
        { key: 'b', amount: '33.33' },
        { key: 'c', amount: '33.34' },
      ],
      '10',
    );
    expect(s(sum(r.map((x) => x.allocated)))).toBe('10.00');
  });
  it('puts the rounding remainder on the largest line', () => {
    const r = allocateProportionally(
      [
        { key: 'small', amount: '10' },
        { key: 'big', amount: '20' },
      ],
      '0.01',
    );
    expect(s(r.find((x) => x.key === 'big')!.allocated)).toBe('0.01');
    expect(s(r.find((x) => x.key === 'small')!.allocated)).toBe('0.00');
  });
  it('fuzz: 2,000 random invoices never lose or create a piastre', () => {
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let n = 0; n < 2000; n++) {
      const lines = Array.from({ length: 1 + Math.floor(rnd() * 8) }, (_, i) => ({
        key: i,
        amount: (Math.floor(rnd() * 100000) / 100).toFixed(2),
      }));
      const base = sum(lines.map((l) => l.amount));
      const total = base.times(rnd()).toDecimalPlaces(2, 1);
      const r = allocateProportionally(lines, total);
      expect(sum(r.map((x) => x.allocated)).equals(total)).toBe(true);
      r.forEach((x, i) => {
        expect(x.allocated.isNegative()).toBe(false);
        expect(x.allocated.lessThanOrEqualTo(lines[i]!.amount)).toBe(true);
      });
    }
  });
  it('refuses to allocate more than the base', () => {
    expect(() => allocateProportionally([{ key: 1, amount: '5' }], '6')).toThrow();
  });
});

describe('computeInvoice', () => {
  it('applies line and invoice discounts and keeps totals consistent', () => {
    const inv = computeInvoice(
      [
        { key: 'lip', quantity: 2, unitPrice: '150', discount: { type: 'PERCENT', value: '10' } },
        { key: 'cream', quantity: 1, unitPrice: '99.99' },
      ],
      { type: 'AMOUNT', value: '20' },
    );
    expect(s(inv.subtotal)).toBe('399.99');
    expect(s(inv.lineDiscountTotal)).toBe('30.00');
    expect(s(inv.invoiceDiscountTotal)).toBe('20.00');
    expect(s(inv.grandTotal)).toBe('349.99');
    expect(s(sum(inv.lines.map((l) => l.netTotal)))).toBe(s(inv.grandTotal));
  });
  it('rejects fractional or zero quantities', () => {
    expect(() => computeInvoice([{ key: 'x', quantity: 1.5, unitPrice: '10' }])).toThrow();
    expect(() => computeInvoice([{ key: 'x', quantity: 0, unitPrice: '10' }])).toThrow();
  });
});

describe('pricing', () => {
  it('Selling Price = Cost × (1 + Profit% / 100)', () => {
    expect(s(priceFromProfit('80', '25'))).toBe('100.00');
    expect(s(priceFromProfit('33.33', '30'))).toBe('43.33');
  });
  it('derives profit % from a manual price', () => {
    expect(profitFromPrice('80', '100')!.toFixed(2)).toBe('25.00');
    expect(profitFromPrice('0', '100')).toBeNull();
  });
});

describe('movingAverageCost (D11)', () => {
  it('weights the existing stock and the receipt', () => {
    // 10 @ 50 + 30 @ 60 = 2300 / 40 = 57.5
    expect(movingAverageCost(10, '50', 30, '60').toFixed(4)).toBe('57.5000');
  });
  it('uses the receipt cost when stock is empty', () => {
    expect(movingAverageCost(0, '0', 5, '12.3456').toFixed(4)).toBe('12.3456');
  });
});

describe('settlePayments', () => {
  it('computes change from cash', () => {
    const r = settlePayments('250', [
      { amount: '200', isCash: true },
      { amount: '100', isCash: false },
    ]);
    expect(s(r.changeDue)).toBe('50.00');
  });
  it('rejects underpayment and non-cash overpayment', () => {
    expect(() => settlePayments('250', [{ amount: '200', isCash: true }])).toThrow();
    expect(() => settlePayments('250', [{ amount: '300', isCash: false }])).toThrow();
  });
});
