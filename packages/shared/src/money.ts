/**
 * Money arithmetic for SAADAWY ERP.
 * - Never use JS floating point for money: every value goes through Decimal.
 * - Amounts are rounded to 2 decimals (piastres) with ROUND_HALF_UP; unit costs keep 4 decimals.
 * - Values cross the API as decimal strings ("125.50").
 */
import Decimal from 'decimal.js';

const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
export { D as Decimal };
export type DecimalInput = Decimal.Value;

export const MONEY_SCALE = 2;
export const COST_SCALE = 4;

export function dec(value: DecimalInput): Decimal {
  const d = new D(value);
  if (!d.isFinite()) throw new RangeError(`Invalid decimal value: ${String(value)}`);
  return d;
}

/** Round to piastres. */
export function money(value: DecimalInput): Decimal {
  return dec(value).toDecimalPlaces(MONEY_SCALE, D.ROUND_HALF_UP);
}

export function cost(value: DecimalInput): Decimal {
  return dec(value).toDecimalPlaces(COST_SCALE, D.ROUND_HALF_UP);
}

export function moneyString(value: DecimalInput): string {
  return money(value).toFixed(MONEY_SCALE);
}

export function sum(values: DecimalInput[]): Decimal {
  return values.reduce<Decimal>((acc, v) => acc.plus(dec(v)), new D(0));
}

export type DiscountInput = { type: 'PERCENT' | 'AMOUNT'; value: DecimalInput } | null | undefined;

/** Resolve a discount (percent or fixed amount) against a base, rounded to piastres, clamped to [0, base]. */
export function resolveDiscount(base: DecimalInput, discount: DiscountInput): Decimal {
  const b = money(base);
  if (!discount) return new D(0);
  const v = dec(discount.value);
  if (v.isNegative()) throw new RangeError('Discount cannot be negative');
  if (discount.type === 'PERCENT') {
    if (v.greaterThan(100)) throw new RangeError('Discount percent cannot exceed 100');
    return money(b.times(v).dividedBy(100));
  }
  if (money(v).greaterThan(b)) throw new RangeError('Discount amount cannot exceed the total');
  return money(v);
}

/** Discount as a percentage of a base (for max-discount policy checks). */
export function discountPercent(base: DecimalInput, discountAmount: DecimalInput): Decimal {
  const b = dec(base);
  if (b.isZero()) return new D(0);
  return dec(discountAmount).times(100).dividedBy(b);
}

/**
 * Decision D14: spread an invoice-level discount over lines proportionally to each line's net value.
 * Each share is rounded to piastres; the rounding remainder goes to the largest line
 * (first one on ties) so that Σ shares === total exactly. No share exceeds its line amount.
 */
export function allocateProportionally<K>(
  lines: { key: K; amount: DecimalInput }[],
  total: DecimalInput,
): { key: K; allocated: Decimal }[] {
  const t = money(total);
  if (t.isNegative()) throw new RangeError('Allocated total cannot be negative');
  const amounts = lines.map((l) => money(l.amount));
  if (amounts.some((a) => a.isNegative())) throw new RangeError('Line amounts cannot be negative');
  const base = sum(amounts);
  if (t.isZero() || lines.length === 0) return lines.map((l) => ({ key: l.key, allocated: new D(0) }));
  if (t.greaterThan(base)) throw new RangeError('Cannot allocate more than the sum of the lines');

  const shares = amounts.map((a) => money(a.times(t).dividedBy(base)));
  let remainder = t.minus(sum(shares));

  // Hand out the remainder one piastre at a time, largest lines first, never exceeding a line amount.
  const order = amounts
    .map((a, i) => ({ a, i }))
    .sort((x, y) => (y.a.comparedTo(x.a) || x.i - y.i));
  const step = new D('0.01');
  let guard = 0;
  while (!remainder.isZero() && guard < 100000) {
    for (const { a, i } of order) {
      if (remainder.isZero()) break;
      const s = shares[i]!;
      if (remainder.isPositive() && s.plus(step).lessThanOrEqualTo(a)) {
        shares[i] = s.plus(step);
        remainder = remainder.minus(step);
      } else if (remainder.isNegative() && s.minus(step).greaterThanOrEqualTo(0)) {
        shares[i] = s.minus(step);
        remainder = remainder.plus(step);
      }
    }
    guard++;
  }
  return lines.map((l, i) => ({ key: l.key, allocated: shares[i]! }));
}

export interface InvoiceLineInput {
  key: string;
  quantity: number;
  unitPrice: DecimalInput;
  discount?: DiscountInput;
}

export interface InvoiceLineResult {
  key: string;
  quantity: number;
  unitPrice: Decimal;
  gross: Decimal;
  lineDiscount: Decimal;
  allocatedInvoiceDiscount: Decimal;
  netTotal: Decimal;
}

export interface InvoiceTotals {
  lines: InvoiceLineResult[];
  subtotal: Decimal;
  lineDiscountTotal: Decimal;
  invoiceDiscountTotal: Decimal;
  grandTotal: Decimal;
}

/** POS invoice maths (taxes disabled by default, decision D15). */
export function computeInvoice(lines: InvoiceLineInput[], invoiceDiscount?: DiscountInput): InvoiceTotals {
  const partial = lines.map((l) => {
    if (!Number.isInteger(l.quantity) || l.quantity <= 0) throw new RangeError('Quantity must be a positive integer');
    const unitPrice = money(l.unitPrice);
    if (unitPrice.isNegative()) throw new RangeError('Unit price cannot be negative');
    const gross = money(unitPrice.times(l.quantity));
    const lineDiscount = resolveDiscount(gross, l.discount);
    return { key: l.key, quantity: l.quantity, unitPrice, gross, lineDiscount, afterLine: gross.minus(lineDiscount) };
  });
  const afterLines = sum(partial.map((p) => p.afterLine));
  const invoiceDiscountTotal = resolveDiscount(afterLines, invoiceDiscount);
  const alloc = allocateProportionally(
    partial.map((p) => ({ key: p.key, amount: p.afterLine })),
    invoiceDiscountTotal,
  );
  const result = partial.map((p, i) => {
    const allocated = alloc[i]!.allocated;
    return {
      key: p.key,
      quantity: p.quantity,
      unitPrice: p.unitPrice,
      gross: p.gross,
      lineDiscount: p.lineDiscount,
      allocatedInvoiceDiscount: allocated,
      netTotal: p.afterLine.minus(allocated),
    };
  });
  return {
    lines: result,
    subtotal: sum(result.map((r) => r.gross)),
    lineDiscountTotal: sum(result.map((r) => r.lineDiscount)),
    invoiceDiscountTotal,
    grandTotal: sum(result.map((r) => r.netTotal)),
  };
}

/** Selling Price = Purchase Cost × (1 + Profit% / 100), rounded to piastres. */
export function priceFromProfit(purchaseCost: DecimalInput, profitPercent: DecimalInput): Decimal {
  return money(dec(purchaseCost).times(dec(profitPercent).dividedBy(100).plus(1)));
}

/** Inverse: profit % from cost and a manually entered price (2 decimals). Null when cost is zero. */
export function profitFromPrice(purchaseCost: DecimalInput, salePrice: DecimalInput): Decimal | null {
  const c = dec(purchaseCost);
  if (c.isZero()) return null;
  return dec(salePrice).minus(c).times(100).dividedBy(c).toDecimalPlaces(2, D.ROUND_HALF_UP);
}

/**
 * Decision D11: moving weighted average cost after a receipt.
 * newAvg = (onHand × avg + qty × unitCost) / (onHand + qty). Negative on-hand is impossible by design.
 */
export function movingAverageCost(
  onHandQty: number,
  currentAvgCost: DecimalInput,
  receivedQty: number,
  receivedUnitCost: DecimalInput,
): Decimal {
  if (onHandQty < 0) throw new RangeError('On-hand quantity cannot be negative');
  if (receivedQty <= 0) throw new RangeError('Received quantity must be positive');
  const totalQty = onHandQty + receivedQty;
  const value = dec(currentAvgCost).times(onHandQty).plus(dec(receivedUnitCost).times(receivedQty));
  return cost(value.dividedBy(totalQty));
}

/** Split a payment set and compute change due; only cash may exceed the remaining amount. */
export function settlePayments(
  grandTotal: DecimalInput,
  payments: { amount: DecimalInput; isCash: boolean }[],
): { paidTotal: Decimal; changeDue: Decimal } {
  const total = money(grandTotal);
  const paid = sum(payments.map((p) => money(p.amount)));
  if (payments.some((p) => money(p.amount).isNegative() || money(p.amount).isZero())) {
    throw new RangeError('Each payment must be a positive amount');
  }
  if (paid.lessThan(total)) throw new RangeError('Payments do not cover the invoice total');
  const nonCash = sum(payments.filter((p) => !p.isCash).map((p) => money(p.amount)));
  if (nonCash.greaterThan(total)) throw new RangeError('Non-cash payments cannot exceed the invoice total');
  return { paidTotal: paid, changeDue: paid.minus(total) };
}
