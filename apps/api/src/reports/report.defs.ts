import { Prisma } from '@prisma/client';
import { ACCOUNTS } from '../finance/ledger';
import { cairoInstant, leaveBalance } from '../hr/employees.service';
import { SETTINGS } from '../settings/settings.service';
import type { Column, ReportContext, ReportDef, Row } from './report.types';

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
const TZ = Prisma.sql`'Africa/Cairo'`;
/** Raw SQL numbers → plain values (money as fixed strings, counts as numbers). */
const m = (v: unknown) => (v === null || v === undefined ? '0.00' : D(v as Prisma.Decimal.Value).toFixed(2));
const i = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const pct = (part: Prisma.Decimal, whole: Prisma.Decimal) => (whole.isZero() ? null : part.times(100).dividedBy(whole).toFixed(1));
const col = (key: string, ar: string, en: string, type: Column['type'], extra: Partial<Column> = {}): Column => ({ key, ar, en, type, ...extra });
const money = (key: string, ar: string, en: string, extra: Partial<Column> = {}) => col(key, ar, en, 'money', { total: true, ...extra });
const count = (key: string, ar: string, en: string) => col(key, ar, en, 'int', { total: true });

/** Posted invoices whose posting time falls in the range (and branch). */
const postedIn = (c: ReportContext, alias = Prisma.sql`i`) =>
  Prisma.sql`${alias}.status = 'POSTED' AND ${alias}."postedAt" >= ${c.start} AND ${alias}."postedAt" < ${c.end} ${c.branch(Prisma.sql`${alias}."branchId"`)}`;
/** Returns made in the range (branch of the return, or of the invoice for old rows). LEFT JOIN si: a return may have no invoice. */
const returnsIn = (c: ReportContext) =>
  Prisma.sql`r.status = 'POSTED' AND r."createdAt" >= ${c.start} AND r."createdAt" < ${c.end} ${c.branch(Prisma.sql`COALESCE(r."branchId", si."branchId")`)}`;

/** Sales grouped by a product attribute: sold − returned, with cost and profit. */
async function salesByProductKey(c: ReportContext, key: Prisma.Sql, label: Prisma.Sql, joins: Prisma.Sql, link?: (id: string) => string) {
  const sold = await c.tx.$queryRaw<{ id: string | null; label: string | null; code: number | null; qty: bigint; net: Prisma.Decimal; cost: Prisma.Decimal }[]>`
    SELECT ${key} AS id, ${label} AS label, MIN(p.code) AS code, SUM(it.quantity)::bigint AS qty, SUM(it."netTotal") AS net, SUM(it.quantity * it."unitCost") AS cost
    FROM sales_items it JOIN sales_invoices i ON i.id = it."invoiceId"
    JOIN product_variants v ON v.id = it."variantId" JOIN products p ON p.id = v."productId" ${joins}
    WHERE ${postedIn(c)} GROUP BY 1, 2`;
  const back = await c.tx.$queryRaw<{ id: string | null; label: string | null; qty: bigint; refund: Prisma.Decimal; cost: Prisma.Decimal }[]>`
    SELECT ${key} AS id, ${label} AS label, SUM(ri.quantity)::bigint AS qty, SUM(ri."refundAmount") AS refund, SUM(ri.quantity * ri."unitCost") AS cost
    FROM return_items ri JOIN returns r ON r.id = ri."returnId" LEFT JOIN sales_invoices si ON si.id = r."invoiceId"
    JOIN product_variants v ON v.id = ri."variantId" JOIN products p ON p.id = v."productId" ${joins}
    WHERE ${returnsIn(c)} GROUP BY 1, 2`;
  const map = new Map<string, { id: string | null; label: string | null; code: number | null; qty: number; rqty: number; net: Prisma.Decimal; ret: Prisma.Decimal; cost: Prisma.Decimal }>();
  const get = (id: string | null, label: string | null, code: number | null = null) => {
    const k = id ?? '—';
    if (!map.has(k)) map.set(k, { id, label, code, qty: 0, rqty: 0, net: D(0), ret: D(0), cost: D(0) });
    return map.get(k)!;
  };
  for (const s of sold) {
    const g = get(s.id, s.label, s.code);
    g.qty += i(s.qty);
    g.net = g.net.plus(s.net);
    g.cost = g.cost.plus(s.cost);
  }
  for (const b of back) {
    const g = get(b.id, b.label);
    g.rqty += i(b.qty);
    g.ret = g.ret.plus(b.refund);
    g.cost = g.cost.minus(D(b.cost).toDecimalPlaces(2));
  }
  return [...map.values()]
    .map((g) => {
      const netSales = g.net.minus(g.ret);
      const cost = g.cost.toDecimalPlaces(2);
      return { _link: g.id && link ? link(g.id) : null, code: g.code, name: g.label ?? '—', qty: g.qty, returnedQty: g.rqty, sales: m(g.net), returns: m(g.ret), netSales: m(netSales), cost: m(cost), profit: m(netSales.minus(cost)), margin: pct(netSales.minus(cost), netSales) } as Row;
    })
    .sort((a, b) => Number(b.netSales) - Number(a.netSales))
    .slice(0, c.f.limit);
}

const productSalesColumns = (first: Column[]): Column[] => [
  ...first,
  count('qty', 'الكمية المباعة', 'Qty sold'),
  count('returnedQty', 'الكمية المرتجعة', 'Qty returned'),
  money('sales', 'المبيعات', 'Sales'),
  money('returns', 'المرتجعات', 'Returns'),
  money('netSales', 'صافي المبيعات', 'Net sales'),
  money('cost', 'التكلفة', 'Cost', { profit: true }),
  money('profit', 'مجمل الربح', 'Gross profit', { profit: true }),
  col('margin', 'هامش %', 'Margin %', 'percent', { profit: true }),
];

/** Daily sales, used by the report and the dashboard (one source of truth). */
export async function dailySales(c: ReportContext) {
  const sold = await c.tx.$queryRaw<{ d: Date; n: bigint; gross: Prisma.Decimal; disc: Prisma.Decimal; net: Prisma.Decimal; ship: Prisma.Decimal; cost: Prisma.Decimal }[]>`
    SELECT (i."postedAt" AT TIME ZONE ${TZ})::date AS d, COUNT(*)::bigint AS n, SUM(i.subtotal) AS gross,
      SUM(i."lineDiscountTotal" + i."invoiceDiscountTotal") AS disc, SUM(i."grandTotal" - i."shippingFee") AS net,
      SUM(i."shippingFee") AS ship, SUM(i."costTotal") AS cost
    FROM sales_invoices i WHERE ${postedIn(c)} GROUP BY 1`;
  const back = await c.tx.$queryRaw<{ d: Date; ret: Prisma.Decimal; cost: Prisma.Decimal }[]>`
    SELECT (r."createdAt" AT TIME ZONE ${TZ})::date AS d, SUM(r."refundTotal") AS ret, SUM(r."costReversal") AS cost
    FROM returns r LEFT JOIN sales_invoices si ON si.id = r."invoiceId" WHERE ${returnsIn(c)} GROUP BY 1`;
  const days = new Map<string, { invoices: number; gross: Prisma.Decimal; discounts: Prisma.Decimal; net: Prisma.Decimal; shipping: Prisma.Decimal; returns: Prisma.Decimal; cost: Prisma.Decimal }>();
  const day = (d: Date) => {
    const k = d.toISOString().slice(0, 10);
    if (!days.has(k)) days.set(k, { invoices: 0, gross: D(0), discounts: D(0), net: D(0), shipping: D(0), returns: D(0), cost: D(0) });
    return days.get(k)!;
  };
  for (const s of sold) Object.assign(day(s.d), { invoices: i(s.n), gross: D(s.gross), discounts: D(s.disc), net: D(s.net), shipping: D(s.ship), cost: D(s.cost) });
  for (const b of back) {
    const x = day(b.d);
    x.returns = x.returns.plus(b.ret);
    x.cost = x.cost.minus(b.cost);
  }
  return [...days.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, x]) => {
      const netSales = x.net.minus(x.returns);
      return {
        date,
        invoices: x.invoices,
        gross: m(x.gross),
        discounts: m(x.discounts),
        net: m(x.net),
        returns: m(x.returns),
        netSales: m(netSales),
        shipping: m(x.shipping),
        cost: m(x.cost),
        profit: m(netSales.minus(x.cost)),
        margin: pct(netSales.minus(x.cost), netSales),
        avgTicket: x.invoices ? m(x.net.dividedBy(x.invoices)) : '0.00',
      } as Row;
    });
}

/** Balance per sub-ledger dimension on one account (credit-positive for liabilities when sign = -1). */
async function ledgerBy(c: ReportContext, account: string, dim: 'supplierId' | 'shippingCompanyId' | 'employeeId') {
  const col = Prisma.raw(`l."${dim}"`);
  return c.tx.$queryRaw<{ id: string; before: Prisma.Decimal; dr: Prisma.Decimal; cr: Prisma.Decimal }[]>`
    SELECT ${col} AS id,
      SUM(CASE WHEN e."entryDate" < ${c.f.from}::date THEN l.debit - l.credit ELSE 0 END) AS before,
      SUM(CASE WHEN e."entryDate" BETWEEN ${c.f.from}::date AND ${c.f.to}::date THEN l.debit ELSE 0 END) AS dr,
      SUM(CASE WHEN e."entryDate" BETWEEN ${c.f.from}::date AND ${c.f.to}::date THEN l.credit ELSE 0 END) AS cr
    FROM journal_lines l JOIN journal_entries e ON e.id = l."entryId" JOIN ledger_accounts a ON a.id = l."ledgerAccountId"
    WHERE a.code = ${account} AND ${col} IS NOT NULL AND e."entryDate" <= ${c.f.to}::date GROUP BY 1`;
}

const shiftDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const cairoToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
/** Change from previous to current, as a percentage (null when there was nothing before). */
const change = (cur: Prisma.Decimal, prev: Prisma.Decimal) => (prev.isZero() ? null : cur.minus(prev).times(100).dividedBy(prev.abs()).toFixed(1));

export const REPORTS: ReportDef[] = [
  // ───────────── Sales ─────────────
  {
    key: 'sales.daily',
    group: 'sales',
    ar: 'المبيعات اليومية',
    en: 'Daily sales',
    filters: ['range', 'branch'],
    chart: { type: 'bar', x: 'date', y: 'netSales' },
    columns: [
      col('date', 'اليوم', 'Day', 'date'),
      count('invoices', 'الفواتير', 'Invoices'),
      money('gross', 'الإجمالي قبل الخصم', 'Gross'),
      money('discounts', 'الخصومات', 'Discounts'),
      money('net', 'المبيعات', 'Sales'),
      money('returns', 'المرتجعات', 'Returns'),
      money('netSales', 'صافي المبيعات', 'Net sales'),
      money('shipping', 'مصاريف الشحن', 'Shipping fees'),
      col('avgTicket', 'متوسط الفاتورة', 'Avg. ticket', 'money'),
      money('cost', 'التكلفة', 'Cost', { profit: true }),
      money('profit', 'مجمل الربح', 'Gross profit', { profit: true }),
      col('margin', 'هامش %', 'Margin %', 'percent', { profit: true }),
    ],
    run: dailySales,
  },
  {
    key: 'sales.byProduct',
    group: 'sales',
    ar: 'المبيعات حسب الصنف',
    en: 'Sales by product',
    filters: ['range', 'branch', 'limit'],
    chart: { type: 'bar', x: 'name', y: 'netSales' },
    columns: productSalesColumns([col('code', 'الكود', 'Code', 'text'), col('name', 'الصنف', 'Product', 'text')]),
    run: (c) => salesByProductKey(c, Prisma.sql`p.id`, Prisma.sql`p."nameAr"`, Prisma.empty, (id) => `/products/${id}`),
  },
  {
    key: 'sales.byCategory',
    group: 'sales',
    ar: 'المبيعات حسب النوع',
    en: 'Sales by category',
    filters: ['range', 'branch'],
    chart: { type: 'bar', x: 'name', y: 'netSales' },
    columns: productSalesColumns([col('name', 'النوع', 'Category', 'text')]),
    run: (c) => salesByProductKey(c, Prisma.sql`p."categoryId"`, Prisma.sql`cat."nameAr"`, Prisma.sql`LEFT JOIN categories cat ON cat.id = p."categoryId"`).then((r) => r.map((x) => ({ ...x, code: null }))),
  },
  {
    key: 'sales.byBrand',
    group: 'sales',
    ar: 'المبيعات حسب البراند',
    en: 'Sales by brand',
    filters: ['range', 'branch', 'limit'],
    chart: { type: 'bar', x: 'name', y: 'netSales' },
    columns: productSalesColumns([col('name', 'البراند', 'Brand', 'text')]),
    run: (c) => salesByProductKey(c, Prisma.sql`p."brandId"`, Prisma.sql`b."nameAr"`, Prisma.sql`LEFT JOIN brands b ON b.id = p."brandId"`),
  },
  {
    key: 'sales.byCashier',
    group: 'sales',
    ar: 'المبيعات حسب الكاشير',
    en: 'Sales by cashier',
    filters: ['range', 'branch'],
    columns: [col('name', 'الكاشير', 'Cashier', 'text'), count('invoices', 'الفواتير', 'Invoices'), money('net', 'المبيعات', 'Sales'), money('returns', 'المرتجعات', 'Returns'), money('netSales', 'صافي المبيعات', 'Net sales'), col('avgTicket', 'متوسط الفاتورة', 'Avg. ticket', 'money')],
    run: async (c) => {
      const sold = await c.tx.$queryRaw<{ id: string; name: string; n: bigint; net: Prisma.Decimal }[]>`
        SELECT u.id, u."displayName" AS name, COUNT(*)::bigint AS n, SUM(i."grandTotal" - i."shippingFee") AS net
        FROM sales_invoices i JOIN users u ON u.id = i."createdById" WHERE ${postedIn(c)} AND i.channel = 'POS' GROUP BY 1, 2`;
      const back = await c.tx.$queryRaw<{ id: string; name: string; ret: Prisma.Decimal }[]>`
        SELECT u.id, u."displayName" AS name, SUM(r."refundTotal") AS ret
        FROM returns r LEFT JOIN sales_invoices si ON si.id = r."invoiceId" JOIN users u ON u.id = r."createdById" WHERE ${returnsIn(c)} GROUP BY 1, 2`;
      const ids = [...new Set([...sold.map((s) => s.id), ...back.map((b) => b.id)])];
      return ids
        .map((id) => {
          const s = sold.find((x) => x.id === id);
          const b = back.find((x) => x.id === id);
          const net = D(s?.net ?? 0);
          const ret = D(b?.ret ?? 0);
          return { name: s?.name ?? b?.name ?? '—', invoices: i(s?.n), net: m(net), returns: m(ret), netSales: m(net.minus(ret)), avgTicket: s ? m(net.dividedBy(i(s.n))) : '0.00' } as Row;
        })
        .sort((a, b) => Number(b.netSales) - Number(a.netSales));
    },
  },
  {
    key: 'sales.bySalesperson',
    group: 'sales',
    ar: 'المبيعات حسب البائع',
    en: 'Sales by salesperson',
    filters: ['range', 'branch'],
    columns: [col('name', 'البائع', 'Salesperson', 'text'), count('invoices', 'الفواتير', 'Invoices'), money('net', 'المبيعات', 'Sales'), money('returns', 'مرتجعات فواتيره', 'Returns on their invoices'), money('netSales', 'صافي المبيعات', 'Net sales')],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ id: string | null; name: string | null; n: bigint; net: Prisma.Decimal; ret: Prisma.Decimal }[]>`
        SELECT e.id, e.name, COUNT(*)::bigint AS n, SUM(i."grandTotal" - i."shippingFee") AS net, SUM(i."returnedTotal") AS ret
        FROM sales_invoices i LEFT JOIN employees e ON e.id = i."salespersonId" WHERE ${postedIn(c)} GROUP BY 1, 2 ORDER BY net DESC`;
      return rows.map((r) => ({ _link: r.id ? `/employees/${r.id}` : null, name: r.name ?? 'بدون بائع', invoices: i(r.n), net: m(r.net), returns: m(r.ret), netSales: m(D(r.net).minus(r.ret)) }));
    },
  },
  {
    key: 'sales.byPaymentMethod',
    group: 'sales',
    ar: 'المقبوضات حسب طريقة الدفع',
    en: 'Receipts by payment method',
    filters: ['range', 'branch'],
    chart: { type: 'bar', x: 'name', y: 'net' },
    columns: [col('name', 'طريقة الدفع', 'Method', 'text'), count('count', 'العمليات', 'Transactions'), money('received', 'المقبوض', 'Received'), money('refunded', 'المردود', 'Refunded'), money('net', 'الصافي', 'Net')],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ name: string; n: bigint; inn: Prisma.Decimal; out: Prisma.Decimal }[]>`
        SELECT pm."nameAr" AS name, COUNT(*)::bigint AS n, SUM(GREATEST(p.amount, 0)) AS inn, SUM(LEAST(p.amount, 0)) AS out
        FROM payments p JOIN payment_methods pm ON pm.id = p."methodId"
        LEFT JOIN sales_invoices i ON i.id = p."invoiceId" LEFT JOIN shipping_orders o ON o.id = p."orderId"
        WHERE p."createdAt" >= ${c.start} AND p."createdAt" < ${c.end} AND (i.id IS NULL OR i.status = 'POSTED')
          ${c.branch(Prisma.sql`COALESCE(i."branchId", o."branchId")`)}
        GROUP BY 1 ORDER BY 3 DESC`;
      return rows.map((r) => ({ name: r.name, count: i(r.n), received: m(r.inn), refunded: m(D(r.out).negated()), net: m(D(r.inn).plus(r.out)) }));
    },
  },
  {
    key: 'sales.byChannel',
    group: 'sales',
    ar: 'المبيعات حسب القناة',
    en: 'Sales by channel',
    filters: ['range', 'branch'],
    columns: [col('channel', 'القناة', 'Channel', 'text'), count('invoices', 'الفواتير', 'Invoices'), money('net', 'المبيعات', 'Sales'), money('shipping', 'مصاريف الشحن', 'Shipping fees'), money('cost', 'التكلفة', 'Cost', { profit: true }), money('profit', 'مجمل الربح', 'Gross profit', { profit: true })],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ ch: string; n: bigint; net: Prisma.Decimal; ship: Prisma.Decimal; cost: Prisma.Decimal }[]>`
        SELECT i.channel::text AS ch, COUNT(*)::bigint AS n, SUM(i."grandTotal" - i."shippingFee") AS net, SUM(i."shippingFee") AS ship, SUM(i."costTotal") AS cost
        FROM sales_invoices i WHERE ${postedIn(c)} GROUP BY 1 ORDER BY 3 DESC`;
      const names: Record<string, string> = { POS: 'المحل (الكاشير)', SHIPPING: 'أوردرات الشحن', WEBSITE: 'الموقع' };
      return rows.map((r) => ({ channel: names[r.ch] ?? r.ch, invoices: i(r.n), net: m(r.net), shipping: m(r.ship), cost: m(r.cost), profit: m(D(r.net).minus(r.cost)) }));
    },
  },
  {
    key: 'sales.byHour',
    group: 'sales',
    ar: 'المبيعات حسب ساعة اليوم',
    en: 'Sales by hour of day',
    filters: ['range', 'branch'],
    chart: { type: 'bar', x: 'hour', y: 'net' },
    columns: [col('hour', 'الساعة', 'Hour', 'text'), count('invoices', 'الفواتير', 'Invoices'), money('net', 'المبيعات', 'Sales'), col('avgTicket', 'متوسط الفاتورة', 'Avg. ticket', 'money')],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ h: number; n: bigint; net: Prisma.Decimal }[]>`
        SELECT EXTRACT(HOUR FROM i."postedAt" AT TIME ZONE ${TZ})::int AS h, COUNT(*)::bigint AS n, SUM(i."grandTotal" - i."shippingFee") AS net
        FROM sales_invoices i WHERE ${postedIn(c)} GROUP BY 1 ORDER BY 1`;
      return rows.map((r) => ({ hour: `${String(r.h).padStart(2, '0')}:00`, invoices: i(r.n), net: m(r.net), avgTicket: m(D(r.net).dividedBy(i(r.n) || 1)) }));
    },
  },
  {
    key: 'sales.byWeekday',
    group: 'sales',
    ar: 'المبيعات حسب يوم الأسبوع',
    en: 'Sales by day of week',
    filters: ['range', 'branch'],
    chart: { type: 'bar', x: 'day', y: 'net' },
    columns: [col('day', 'اليوم', 'Day', 'text'), count('days', 'عدد الأيام', 'Days'), count('invoices', 'الفواتير', 'Invoices'), money('net', 'المبيعات', 'Sales'), col('perDay', 'متوسط اليوم', 'Avg. per day', 'money'), col('avgTicket', 'متوسط الفاتورة', 'Avg. ticket', 'money')],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ dow: number; n: bigint; days: bigint; net: Prisma.Decimal }[]>`
        SELECT EXTRACT(DOW FROM i."postedAt" AT TIME ZONE ${TZ})::int AS dow, COUNT(*)::bigint AS n,
          COUNT(DISTINCT (i."postedAt" AT TIME ZONE ${TZ})::date)::bigint AS days, SUM(i."grandTotal" - i."shippingFee") AS net
        FROM sales_invoices i WHERE ${postedIn(c)} GROUP BY 1`;
      // The Egyptian week starts on Saturday.
      const names = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
      return [6, 0, 1, 2, 3, 4, 5].flatMap((dow) => {
        const r = rows.find((x) => x.dow === dow);
        if (!r) return [];
        return [{ day: names[dow]!, days: i(r.days), invoices: i(r.n), net: m(r.net), perDay: m(D(r.net).dividedBy(i(r.days) || 1)), avgTicket: m(D(r.net).dividedBy(i(r.n) || 1)) }];
      });
    },
  },
  {
    key: 'sales.periodCompare',
    group: 'sales',
    ar: 'مقارنة فترتين (حسب الفرع)',
    en: 'Period comparison by branch',
    filters: ['range', 'branch'],
    columns: [
      col('branch', 'الفرع', 'Branch', 'text'),
      money('netSales', 'صافي المبيعات', 'Net sales'),
      money('prevNetSales', 'الفترة السابقة', 'Previous period'),
      col('salesChange', 'التغيير %', 'Change %', 'percent'),
      count('invoices', 'الفواتير', 'Invoices'),
      count('prevInvoices', 'فواتير الفترة السابقة', 'Previous invoices'),
      money('profit', 'مجمل الربح', 'Gross profit', { profit: true }),
      money('prevProfit', 'ربح الفترة السابقة', 'Previous profit', { profit: true }),
      col('profitChange', 'تغيير الربح %', 'Profit change %', 'percent', { profit: true }),
    ],
    run: async (c) => {
      // The previous period has the same length and ends the day before "from".
      const span = Math.round((Date.parse(c.f.to) - Date.parse(c.f.from)) / 86_400_000) + 1;
      const pf = shiftDays(c.f.from, -span);
      const prev: ReportContext = { ...c, f: { ...c.f, from: pf, to: shiftDays(c.f.from, -1) }, start: cairoInstant(pf, '00:00'), end: c.start };
      const branches = await c.tx.$queryRaw<{ id: string; name: string }[]>`SELECT b.id, b."nameAr" AS name FROM branches b WHERE TRUE ${c.branch(Prisma.sql`b.id`)} ORDER BY b.code`;
      const out: Row[] = [];
      for (const b of branches) {
        const one = (x: ReportContext): ReportContext => ({ ...x, branch: (column) => Prisma.sql`AND ${column} = ${b.id}::uuid` });
        const sum = (rows: Row[], k: string) => rows.reduce((t, r) => t.plus(D((r[k] as string) ?? 0)), D(0));
        const [now, before] = [await dailySales(one(c)), await dailySales(one(prev))];
        if (!now.length && !before.length) continue;
        const [ns, ps, np, pp] = [sum(now, 'netSales'), sum(before, 'netSales'), sum(now, 'profit'), sum(before, 'profit')];
        out.push({
          branch: b.name,
          netSales: m(ns),
          prevNetSales: m(ps),
          salesChange: change(ns, ps),
          invoices: now.reduce((t, r) => t + Number(r.invoices), 0),
          prevInvoices: before.reduce((t, r) => t + Number(r.invoices), 0),
          profit: m(np),
          prevProfit: m(pp),
          profitChange: change(np, pp),
        });
      }
      return out;
    },
  },
  {
    key: 'sales.invoices',
    group: 'sales',
    ar: 'سجل الفواتير',
    en: 'Invoice register',
    filters: ['range', 'branch', 'limit'],
    columns: [
      col('number', 'رقم الفاتورة', 'Invoice', 'text'),
      col('postedAt', 'التاريخ', 'Date', 'datetime'),
      col('channel', 'القناة', 'Channel', 'text'),
      col('customer', 'العميل', 'Customer', 'text'),
      col('cashier', 'الكاشير', 'Cashier', 'text'),
      money('discount', 'الخصم', 'Discount'),
      money('total', 'الإجمالي', 'Total'),
      money('returned', 'المرتجع', 'Returned'),
      money('cost', 'التكلفة', 'Cost', { profit: true }),
      money('profit', 'الربح', 'Profit', { profit: true }),
    ],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ id: string; number: string; postedAt: Date; ch: string; cust: string | null; cashier: string; disc: Prisma.Decimal; total: Prisma.Decimal; ship: Prisma.Decimal; ret: Prisma.Decimal; cost: Prisma.Decimal }[]>`
        SELECT i.id, i.number, i."postedAt", i.channel::text AS ch, COALESCE(cu.name, i."customerName") AS cust, u."displayName" AS cashier,
          i."lineDiscountTotal" + i."invoiceDiscountTotal" AS disc, i."grandTotal" AS total, i."shippingFee" AS ship, i."returnedTotal" AS ret, i."costTotal" AS cost
        FROM sales_invoices i JOIN users u ON u.id = i."createdById" LEFT JOIN customers cu ON cu.id = i."customerId"
        WHERE ${postedIn(c)} ORDER BY i."postedAt" DESC LIMIT ${c.f.limit}`;
      return rows.map((r) => ({ _link: `/invoices/${r.id}`, number: r.number, postedAt: r.postedAt.toISOString(), channel: r.ch, customer: r.cust ?? '—', cashier: r.cashier, discount: m(r.disc), total: m(r.total), returned: m(r.ret), cost: m(r.cost), profit: m(D(r.total).minus(r.ship).minus(r.cost)) }));
    },
  },
  {
    key: 'sales.returns',
    group: 'sales',
    ar: 'المرتجعات',
    en: 'Returns',
    filters: ['range', 'branch', 'limit'],
    columns: [
      col('number', 'رقم المرتجع', 'Return', 'text'),
      col('createdAt', 'التاريخ', 'Date', 'datetime'),
      col('invoice', 'الفاتورة', 'Invoice', 'text'),
      col('kind', 'النوع', 'Kind', 'text'),
      col('reason', 'السبب', 'Reason', 'text'),
      col('by', 'بواسطة', 'By', 'text'),
      money('refund', 'قيمة المرتجع', 'Return value'),
      money('cash', 'رُد نقدًا', 'Cash refunded'),
      money('exchange', 'استبدال', 'Exchange credit'),
    ],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ number: string; createdAt: Date; inv: string | null; invId: string | null; kind: string; reason: string; by: string; refund: Prisma.Decimal; cash: Prisma.Decimal; ex: Prisma.Decimal }[]>`
        SELECT r.number, r."createdAt", si.number AS inv, si.id AS "invId", r.kind::text AS kind, r.reason, u."displayName" AS by, r."refundTotal" AS refund, r."cashRefund" AS cash, r."exchangeCredit" AS ex
        FROM returns r LEFT JOIN sales_invoices si ON si.id = r."invoiceId" JOIN users u ON u.id = r."createdById"
        WHERE ${returnsIn(c)} ORDER BY r."createdAt" DESC LIMIT ${c.f.limit}`;
      const kinds: Record<string, string> = { FULL: 'مرتجع كامل', PARTIAL: 'مرتجع جزئي', EXCHANGE: 'استبدال' };
      return rows.map((r) => ({ _link: r.invId ? `/invoices/${r.invId}` : null, number: r.number, createdAt: r.createdAt.toISOString(), invoice: r.inv ?? '—', kind: r.invId ? (kinds[r.kind] ?? r.kind) : 'من غير فاتورة', reason: r.reason, by: r.by, refund: m(r.refund), cash: m(r.cash), exchange: m(r.ex) }));
    },
  },
  {
    key: 'sales.discounts',
    group: 'sales',
    ar: 'الخصومات',
    en: 'Discounts',
    filters: ['range', 'branch', 'limit'],
    columns: [col('number', 'الفاتورة', 'Invoice', 'text'), col('postedAt', 'التاريخ', 'Date', 'datetime'), col('cashier', 'الكاشير', 'Cashier', 'text'), money('subtotal', 'قبل الخصم', 'Before discount'), money('discount', 'الخصم', 'Discount'), col('percent', 'نسبة الخصم', 'Discount %', 'percent'), col('approvedBy', 'وافق', 'Approved by', 'text')],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ id: string; number: string; postedAt: Date; cashier: string; sub: Prisma.Decimal; disc: Prisma.Decimal; appr: string | null }[]>`
        SELECT i.id, i.number, i."postedAt", u."displayName" AS cashier, i.subtotal AS sub, i."lineDiscountTotal" + i."invoiceDiscountTotal" AS disc, a."displayName" AS appr
        FROM sales_invoices i JOIN users u ON u.id = i."createdById" LEFT JOIN users a ON a.id = i."discountApprovedById"
        WHERE ${postedIn(c)} AND i."lineDiscountTotal" + i."invoiceDiscountTotal" > 0 ORDER BY disc DESC LIMIT ${c.f.limit}`;
      return rows.map((r) => ({ _link: `/invoices/${r.id}`, number: r.number, postedAt: r.postedAt.toISOString(), cashier: r.cashier, subtotal: m(r.sub), discount: m(r.disc), percent: pct(D(r.disc), D(r.sub)), approvedBy: r.appr ?? '—' }));
    },
  },

  // ───────────── Inventory ─────────────
  {
    key: 'inventory.valuation',
    group: 'inventory',
    ar: 'قيمة المخزون',
    en: 'Stock valuation',
    permissions: ['inventory.view', 'products.view_cost'],
    filters: ['branch', 'limit'],
    columns: [col('code', 'الكود', 'Code', 'text'), col('name', 'الصنف', 'Product', 'text'), count('onHand', 'الرصيد', 'On hand'), count('reserved', 'محجوز', 'Reserved'), col('avgCost', 'متوسط التكلفة', 'Avg. cost', 'money'), money('value', 'القيمة بالتكلفة', 'Value at cost'), money('retail', 'القيمة بسعر البيع', 'Value at sale price')],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ pid: string; code: number; name: string; vname: string | null; on: bigint; res: bigint; avg: Prisma.Decimal; value: Prisma.Decimal; retail: Prisma.Decimal }[]>`
        SELECT p.id AS pid, p.code, p."nameAr" AS name, v."nameAr" AS vname, SUM(b."onHand")::bigint AS on, SUM(b.reserved)::bigint AS res, v."avgCost" AS avg,
          SUM(b."onHand") * v."avgCost" AS value, SUM(b."onHand") * COALESCE(v."salePrice", p."salePrice") AS retail
        FROM inventory_balances b JOIN storage_locations l ON l.id = b."locationId" AND l.condition = 'SELLABLE'
        JOIN product_variants v ON v.id = b."variantId" JOIN products p ON p.id = v."productId"
        WHERE b."onHand" > 0 ${c.branch(Prisma.sql`l."branchId"`)}
        GROUP BY p.id, p.code, p."nameAr", v.id, v."nameAr", v."avgCost" ORDER BY value DESC`;
      return rows.map((r) => ({ _link: `/products/${r.pid}`, code: r.code, name: r.vname ? `${r.name} — ${r.vname}` : r.name, onHand: i(r.on), reserved: i(r.res), avgCost: m(r.avg), value: m(r.value), retail: m(r.retail) })).slice(0, Math.max(c.f.limit, 100000));
    },
  },
  {
    key: 'inventory.lowStock',
    group: 'inventory',
    ar: 'أصناف تحت حد الطلب',
    en: 'Below reorder level',
    permissions: ['inventory.view'],
    filters: ['branch'],
    columns: [col('code', 'الكود', 'Code', 'text'), col('name', 'الصنف', 'Product', 'text'), count('available', 'المتاح', 'Available'), col('minStock', 'حد الطلب', 'Reorder level', 'int'), count('shortage', 'الناقص', 'Shortage')],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ id: string; code: number; name: string; avail: bigint; min: number }[]>`
        SELECT p.id, p.code, p."nameAr" AS name, COALESCE(SUM(b."onHand" - b.reserved) FILTER (WHERE l.condition = 'SELLABLE' ${c.branch(Prisma.sql`l."branchId"`)}), 0)::bigint AS avail, p."minStock" AS min
        FROM products p JOIN product_variants v ON v."productId" = p.id
        LEFT JOIN inventory_balances b ON b."variantId" = v.id LEFT JOIN storage_locations l ON l.id = b."locationId"
        WHERE p.status = 'ACTIVE' AND p."minStock" > 0 GROUP BY p.id HAVING COALESCE(SUM(b."onHand" - b.reserved) FILTER (WHERE l.condition = 'SELLABLE' ${c.branch(Prisma.sql`l."branchId"`)}), 0) <= p."minStock"
        ORDER BY (p."minStock" - COALESCE(SUM(b."onHand" - b.reserved) FILTER (WHERE l.condition = 'SELLABLE'), 0)) DESC`;
      return rows.map((r) => ({ _link: `/products/${r.id}`, code: r.code, name: r.name, available: i(r.avail), minStock: r.min, shortage: r.min - i(r.avail) }));
    },
  },
  {
    key: 'inventory.movements',
    group: 'inventory',
    ar: 'ملخص حركة المخزون',
    en: 'Stock movement summary',
    permissions: ['inventory.view'],
    filters: ['range', 'branch'],
    columns: [col('type', 'نوع الحركة', 'Movement', 'text'), count('count', 'الحركات', 'Movements'), count('qtyIn', 'وارد', 'In'), count('qtyOut', 'منصرف', 'Out'), money('value', 'القيمة بالتكلفة', 'Value at cost', { profit: true })],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ t: string; n: bigint; inn: bigint; out: bigint; value: Prisma.Decimal }[]>`
        SELECT mv.type::text AS t, COUNT(*)::bigint AS n, SUM(GREATEST(mv.quantity, 0))::bigint AS inn, SUM(GREATEST(-mv.quantity, 0))::bigint AS out, SUM(ABS(mv.quantity) * mv."unitCost") AS value
        FROM inventory_movements mv JOIN storage_locations l ON l.id = mv."locationId"
        WHERE mv."createdAt" >= ${c.start} AND mv."createdAt" < ${c.end} ${c.branch(Prisma.sql`l."branchId"`)} GROUP BY 1 ORDER BY 2 DESC`;
      const names: Record<string, string> = { OPENING: 'رصيد افتتاحي', PURCHASE_RECEIPT: 'استلام مشتريات', PURCHASE_RETURN: 'مرتجع مشتريات', SALE: 'بيع', SALE_RETURN: 'مرتجع بيع', DAMAGE: 'تالف', LOSS: 'فاقد', EXPIRED: 'منتهي الصلاحية', ADJUSTMENT: 'تسوية', STOCKTAKE: 'جرد', TRANSFER_OUT: 'تحويل صادر', TRANSFER_IN: 'تحويل وارد', SHIPMENT_OUT: 'خروج شحنة', SHIPMENT_RETURN: 'مرتجع شحنة' };
      return rows.map((r) => ({ type: names[r.t] ?? r.t, count: i(r.n), qtyIn: i(r.inn), qtyOut: i(r.out), value: m(r.value) }));
    },
  },
  {
    key: 'inventory.losses',
    group: 'inventory',
    ar: 'التالف والفاقد وعجز الجرد',
    en: 'Damage, loss & stocktake shortages',
    permissions: ['inventory.view'],
    filters: ['range', 'branch', 'limit'],
    columns: [col('createdAt', 'التاريخ', 'Date', 'datetime'), col('name', 'الصنف', 'Product', 'text'), col('type', 'النوع', 'Type', 'text'), count('qty', 'الكمية', 'Qty'), money('value', 'القيمة بالتكلفة', 'Value at cost', { profit: true }), col('reason', 'السبب', 'Reason', 'text')],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ at: Date; pid: string; name: string; t: string; q: number; value: Prisma.Decimal; reason: string | null }[]>`
        SELECT mv."createdAt" AS at, p.id AS pid, p."nameAr" AS name, mv.type::text AS t, -mv.quantity AS q, -mv.quantity * mv."unitCost" AS value, mv.reason
        FROM inventory_movements mv JOIN storage_locations l ON l.id = mv."locationId" JOIN product_variants v ON v.id = mv."variantId" JOIN products p ON p.id = v."productId"
        WHERE mv.quantity < 0 AND mv.type IN ('DAMAGE', 'LOSS', 'EXPIRED', 'STOCKTAKE', 'ADJUSTMENT')
          AND mv."createdAt" >= ${c.start} AND mv."createdAt" < ${c.end} ${c.branch(Prisma.sql`l."branchId"`)}
        ORDER BY mv."createdAt" DESC LIMIT ${c.f.limit}`;
      const names: Record<string, string> = { DAMAGE: 'تالف', LOSS: 'فاقد', EXPIRED: 'منتهي', STOCKTAKE: 'عجز جرد', ADJUSTMENT: 'تسوية' };
      return rows.map((r) => ({ _link: `/products/${r.pid}`, createdAt: r.at.toISOString(), name: r.name, type: names[r.t] ?? r.t, qty: r.q, value: m(r.value), reason: r.reason ?? '' }));
    },
  },
  {
    key: 'inventory.expiring',
    group: 'inventory',
    ar: 'تشغيلات قاربت على الانتهاء',
    en: 'Batches nearing expiry',
    permissions: ['inventory.view'],
    filters: ['branch', 'days'],
    columns: [col('name', 'الصنف', 'Product', 'text'), col('batch', 'التشغيلة', 'Batch', 'text'), col('expiry', 'تاريخ الانتهاء', 'Expiry', 'date'), col('daysLeft', 'الأيام المتبقية', 'Days left', 'int'), count('qty', 'الكمية', 'Qty')],
    run: async (c) => {
      const days = c.f.days ?? 60;
      const rows = await c.tx.$queryRaw<{ pid: string; name: string; batch: string; exp: Date; q: bigint }[]>`
        SELECT p.id AS pid, p."nameAr" AS name, bt."batchNumber" AS batch, bt."expiryDate" AS exp, SUM(bb."onHand")::bigint AS q
        FROM batches bt JOIN batch_balances bb ON bb."batchId" = bt.id JOIN storage_locations l ON l.id = bb."locationId"
        JOIN product_variants v ON v.id = bt."variantId" JOIN products p ON p.id = v."productId"
        WHERE bb."onHand" > 0 AND bt."expiryDate" IS NOT NULL AND bt."expiryDate" <= (now() AT TIME ZONE ${TZ})::date + ${days}::int ${c.branch(Prisma.sql`l."branchId"`)}
        GROUP BY 1, 2, 3, 4 ORDER BY 4`;
      const today = Date.parse(new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' }));
      return rows.map((r) => ({ _link: `/products/${r.pid}`, name: r.name, batch: r.batch, expiry: r.exp.toISOString().slice(0, 10), daysLeft: Math.round((r.exp.getTime() - today) / 86_400_000), qty: i(r.q) }));
    },
  },
  {
    key: 'inventory.slowMoving',
    group: 'inventory',
    ar: 'أصناف راكدة',
    en: 'Slow-moving stock',
    permissions: ['inventory.view'],
    filters: ['branch', 'days', 'limit'],
    columns: [col('code', 'الكود', 'Code', 'text'), col('name', 'الصنف', 'Product', 'text'), count('onHand', 'الرصيد', 'On hand'), money('value', 'القيمة بالتكلفة', 'Value at cost', { profit: true }), col('lastSale', 'آخر بيع', 'Last sale', 'date')],
    run: async (c) => {
      const days = c.f.days ?? 90;
      const rows = await c.tx.$queryRaw<{ id: string; code: number; name: string; on: bigint; value: Prisma.Decimal; last: Date | null }[]>`
        SELECT p.id, p.code, p."nameAr" AS name, SUM(b."onHand")::bigint AS on, SUM(b."onHand" * v."avgCost") AS value,
          (SELECT MAX(mv."createdAt") FROM inventory_movements mv JOIN product_variants v2 ON v2.id = mv."variantId" WHERE v2."productId" = p.id AND mv.type IN ('SALE', 'SHIPMENT_OUT')) AS last
        FROM inventory_balances b JOIN storage_locations l ON l.id = b."locationId" AND l.condition = 'SELLABLE'
        JOIN product_variants v ON v.id = b."variantId" JOIN products p ON p.id = v."productId"
        WHERE b."onHand" > 0 ${c.branch(Prisma.sql`l."branchId"`)}
        GROUP BY p.id HAVING COALESCE((SELECT MAX(mv."createdAt") FROM inventory_movements mv JOIN product_variants v2 ON v2.id = mv."variantId" WHERE v2."productId" = p.id AND mv.type IN ('SALE', 'SHIPMENT_OUT')), 'epoch') < now() - make_interval(days => ${days}::int)
        ORDER BY value DESC LIMIT ${c.f.limit}`;
      return rows.map((r) => ({ _link: `/products/${r.id}`, code: r.code, name: r.name, onHand: i(r.on), value: m(r.value), lastSale: r.last ? r.last.toISOString().slice(0, 10) : null }));
    },
  },

  // ───────────── Finance ─────────────
  {
    key: 'finance.cashFlow',
    group: 'finance',
    ar: 'حركة الخزن والحسابات',
    en: 'Cash movement by account',
    permissions: ['finance.accounts.manage'],
    filters: ['range', 'branch'],
    columns: [col('name', 'الحساب', 'Account', 'text'), money('opening', 'رصيد أول المدة', 'Opening'), money('inflow', 'وارد', 'In'), money('outflow', 'منصرف', 'Out'), money('closing', 'رصيد آخر المدة', 'Closing')],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ name: string; open: Prisma.Decimal; inn: Prisma.Decimal; out: Prisma.Decimal }[]>`
        SELECT a.name,
          COALESCE(SUM(t.amount) FILTER (WHERE t."createdAt" < ${c.start}), 0) AS open,
          COALESCE(SUM(t.amount) FILTER (WHERE t."createdAt" >= ${c.start} AND t."createdAt" < ${c.end} AND t.amount > 0), 0) AS inn,
          COALESCE(SUM(-t.amount) FILTER (WHERE t."createdAt" >= ${c.start} AND t."createdAt" < ${c.end} AND t.amount < 0), 0) AS out
        FROM financial_accounts a LEFT JOIN financial_transactions t ON t."accountId" = a.id
        WHERE (a.status = 'ACTIVE' OR a.balance <> 0) ${c.f.branchId ? Prisma.sql`AND (a."branchId" = ${c.f.branchId}::uuid OR a."branchId" IS NULL)` : Prisma.empty}
        GROUP BY a.id, a.name, a."isDefault" ORDER BY a."isDefault" DESC, a.name`;
      return rows.map((r) => ({ name: r.name, opening: m(r.open), inflow: m(r.inn), outflow: m(r.out), closing: m(D(r.open).plus(r.inn).minus(r.out)) }));
    },
  },
  {
    key: 'finance.expensesByCategory',
    group: 'finance',
    ar: 'المصروفات حسب التصنيف',
    en: 'Expenses by category',
    permissions: ['finance.ledger.view'],
    filters: ['range', 'branch'],
    chart: { type: 'bar', x: 'name', y: 'total' },
    columns: [col('name', 'التصنيف', 'Category', 'text'), count('count', 'العدد', 'Count'), money('total', 'الإجمالي', 'Total'), col('share', 'النسبة %', 'Share %', 'percent')],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ name: string; n: bigint; total: Prisma.Decimal }[]>`
        SELECT ec."nameAr" AS name, COUNT(*)::bigint AS n, SUM(x.amount) AS total
        FROM expenses x JOIN expense_categories ec ON ec.id = x."categoryId"
        WHERE x.approval = 'APPROVED' AND x."expenseDate" BETWEEN ${c.f.from}::date AND ${c.f.to}::date ${c.branch(Prisma.sql`x."branchId"`)}
        GROUP BY 1 ORDER BY 3 DESC`;
      const all = rows.reduce((s, r) => s.plus(r.total), D(0));
      return rows.map((r) => ({ name: r.name, count: i(r.n), total: m(r.total), share: pct(D(r.total), all) }));
    },
  },
  {
    key: 'finance.incomeStatement',
    group: 'finance',
    ar: 'قائمة الدخل',
    en: 'Income statement',
    permissions: ['finance.ledger.view', 'reports.view_profit'],
    filters: ['range'],
    columns: [col('code', 'رقم الحساب', 'Account', 'text'), col('name', 'البند', 'Line', 'text'), col('amount', 'المبلغ', 'Amount', 'money')],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ code: string; name: string; type: string; d: Prisma.Decimal; cr: Prisma.Decimal }[]>`
        SELECT a.code, a."nameAr" AS name, a.type::text AS type, SUM(l.debit) AS d, SUM(l.credit) AS cr
        FROM journal_lines l JOIN journal_entries e ON e.id = l."entryId" JOIN ledger_accounts a ON a.id = l."ledgerAccountId"
        WHERE a.type IN ('REVENUE', 'EXPENSE') AND e."entryDate" BETWEEN ${c.f.from}::date AND ${c.f.to}::date GROUP BY 1, 2, 3 ORDER BY 1`;
      const revenue = rows.filter((r) => r.type === 'REVENUE').map((r) => ({ code: r.code, name: r.name, amount: D(r.cr).minus(r.d) }));
      const expense = rows.filter((r) => r.type === 'EXPENSE').map((r) => ({ code: r.code, name: r.name, amount: D(r.d).minus(r.cr) }));
      const tr = revenue.reduce((s, r) => s.plus(r.amount), D(0));
      const te = expense.reduce((s, r) => s.plus(r.amount), D(0));
      return [
        ...revenue.map((r) => ({ code: r.code, name: r.name, amount: m(r.amount) })),
        { code: '', name: 'إجمالي الإيرادات', amount: m(tr), _strong: 1 },
        ...expense.map((r) => ({ code: r.code, name: r.name, amount: m(r.amount) })),
        { code: '', name: 'إجمالي المصروفات والتكاليف', amount: m(te), _strong: 1 },
        { code: '', name: 'صافي الربح', amount: m(tr.minus(te)), _strong: 1 },
      ] as Row[];
    },
  },
  {
    key: 'finance.shifts',
    group: 'finance',
    ar: 'الورديات وفروقها',
    en: 'Shifts & differences',
    permissions: ['shifts.approve'],
    filters: ['range', 'branch', 'limit'],
    columns: [col('number', 'الوردية', 'Shift', 'text'), col('openedAt', 'الفتح', 'Opened', 'datetime'), col('closedAt', 'الإغلاق', 'Closed', 'datetime'), col('cashier', 'الكاشير', 'Cashier', 'text'), money('expected', 'المتوقع', 'Expected'), money('counted', 'المعدود', 'Counted'), money('difference', 'الفرق', 'Difference'), col('status', 'الحالة', 'Status', 'text')],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ number: string; o: Date; cl: Date | null; u: string; ex: Prisma.Decimal | null; co: Prisma.Decimal | null; diff: Prisma.Decimal | null; st: string; appr: Date | null }[]>`
        SELECT s.number, s."openedAt" AS o, s."closedAt" AS cl, u."displayName" AS u, s."expectedCash" AS ex, s."countedCash" AS co, s.difference AS diff, s.status::text AS st, s."approvedAt" AS appr
        FROM shifts s JOIN users u ON u.id = s."openedById" WHERE s."openedAt" >= ${c.start} AND s."openedAt" < ${c.end} ${c.branch(Prisma.sql`s."branchId"`)}
        ORDER BY s."openedAt" DESC LIMIT ${c.f.limit}`;
      return rows.map((r) => ({ number: r.number, openedAt: r.o.toISOString(), closedAt: r.cl?.toISOString() ?? null, cashier: r.u, expected: m(r.ex), counted: m(r.co), difference: m(r.diff), status: r.st === 'OPEN' ? 'مفتوحة' : r.appr ? 'معتمدة' : 'مغلقة' }));
    },
  },

  // ───────────── Customers, suppliers, shipping, HR ─────────────
  {
    key: 'customers.top',
    group: 'customers',
    ar: 'أفضل العملاء',
    en: 'Top customers',
    permissions: ['customers.manage'],
    filters: ['range', 'branch', 'limit'],
    columns: [col('code', 'الكود', 'Code', 'text'), col('name', 'العميل', 'Customer', 'text'), col('phone', 'الهاتف', 'Phone', 'text'), count('invoices', 'الفواتير', 'Invoices'), money('spent', 'المشتريات', 'Purchases'), money('returns', 'المرتجعات', 'Returns'), money('net', 'الصافي', 'Net'), col('last', 'آخر شراء', 'Last purchase', 'datetime')],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ id: string; code: number; name: string; phone: string; n: bigint; spent: Prisma.Decimal; ret: Prisma.Decimal; last: Date }[]>`
        SELECT cu.id, cu.code, cu.name, cu.phone, COUNT(*)::bigint AS n, SUM(i."grandTotal") AS spent, SUM(i."returnedTotal") AS ret, MAX(i."postedAt") AS last
        FROM sales_invoices i JOIN customers cu ON cu.id = i."customerId" WHERE ${postedIn(c)}
        GROUP BY 1, 2, 3, 4 ORDER BY SUM(i."grandTotal" - i."returnedTotal") DESC LIMIT ${c.f.limit}`;
      return rows.map((r) => ({ _link: `/customers/${r.id}`, code: r.code, name: r.name, phone: r.phone?.startsWith('20') ? `0${r.phone.slice(2)}` : r.phone, invoices: i(r.n), spent: m(r.spent), returns: m(r.ret), net: m(D(r.spent).minus(r.ret)), last: r.last.toISOString() }));
    },
  },
  {
    key: 'customers.inactive',
    group: 'customers',
    ar: 'عملاء انقطعوا عن الشراء',
    en: 'Lapsed customers',
    permissions: ['customers.manage'],
    filters: ['branch', 'days', 'limit'],
    columns: [col('code', 'الكود', 'Code', 'text'), col('name', 'العميل', 'Customer', 'text'), col('phone', 'الهاتف', 'Phone', 'text'), count('invoices', 'عدد الفواتير', 'Invoices'), money('net', 'إجمالي مشترياته', 'Total bought'), col('last', 'آخر شراء', 'Last purchase', 'date'), col('daysSince', 'من كام يوم', 'Days since', 'int')],
    run: async (c) => {
      // Customers who bought before but nothing in the last N days (default 60), best customers first.
      const days = c.f.days ?? 60;
      const rows = await c.tx.$queryRaw<{ id: string; code: number; name: string; phone: string | null; n: bigint; net: Prisma.Decimal; last: Date }[]>`
        SELECT cu.id, cu.code, cu.name, cu.phone, COUNT(*)::bigint AS n, SUM(i."grandTotal" - i."returnedTotal") AS net, MAX(i."postedAt") AS last
        FROM sales_invoices i JOIN customers cu ON cu.id = i."customerId"
        WHERE i.status = 'POSTED' AND cu.status = 'ACTIVE' ${c.branch(Prisma.sql`i."branchId"`)}
        GROUP BY 1, 2, 3, 4 HAVING MAX(i."postedAt") < now() - make_interval(days => ${days}::int)
        ORDER BY net DESC LIMIT ${c.f.limit}`;
      const today = Date.parse(`${cairoToday()}T00:00:00Z`);
      return rows.map((r) => {
        const last = r.last.toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
        return { _link: `/customers/${r.id}`, code: r.code, name: r.name, phone: r.phone?.startsWith('20') ? `0${r.phone.slice(2)}` : r.phone, invoices: i(r.n), net: m(r.net), last, daysSince: Math.round((today - Date.parse(`${last}T00:00:00Z`)) / 86_400_000) };
      });
    },
  },
  {
    key: 'purchasing.bySupplier',
    group: 'purchasing',
    ar: 'المشتريات حسب المورد',
    en: 'Purchases by supplier',
    permissions: ['suppliers.manage'],
    filters: ['range', 'branch'],
    columns: [col('code', 'الكود', 'Code', 'text'), col('name', 'المورد', 'Supplier', 'text'), count('invoices', 'الفواتير', 'Invoices'), money('ordered', 'المطلوب', 'Ordered'), money('received', 'المستلم', 'Received'), money('returned', 'المرتجع', 'Returned'), money('paid', 'المدفوع عليها', 'Paid'), money('remaining', 'الباقي عليها', 'Outstanding')],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ id: string; code: number; name: string; n: bigint; ord: Prisma.Decimal; rec: Prisma.Decimal; ret: Prisma.Decimal; paid: Prisma.Decimal }[]>`
        SELECT s.id, s.code, s.name, COUNT(*)::bigint AS n, SUM(p."grandTotal") AS ord, SUM(p."receivedTotal") AS rec, SUM(p."returnedTotal") AS ret, SUM(p."paidTotal") AS paid
        FROM purchase_invoices p JOIN suppliers s ON s.id = p."supplierId"
        WHERE p.status NOT IN ('DRAFT', 'CANCELLED') AND p."purchaseDate" BETWEEN ${c.f.from}::date AND ${c.f.to}::date ${c.branch(Prisma.sql`p."branchId"`)}
        GROUP BY 1, 2, 3 ORDER BY SUM(p."receivedTotal") DESC`;
      return rows.map((r) => ({ _link: `/suppliers/${r.id}`, code: r.code, name: r.name, invoices: i(r.n), ordered: m(r.ord), received: m(r.rec), returned: m(r.ret), paid: m(r.paid), remaining: m(D(r.rec).minus(r.ret).minus(r.paid)) }));
    },
  },
  {
    key: 'suppliers.aging',
    group: 'purchasing',
    ar: 'أعمار ديون الموردين',
    en: 'Supplier aging',
    permissions: ['suppliers.manage'],
    filters: [],
    columns: [col('code', 'الكود', 'Code', 'text'), col('name', 'المورد', 'Supplier', 'text'), money('balance', 'المستحق', 'Owed'), money('notDue', 'لسه ما استحقش', 'Not due'), money('d30', 'متأخر 1–30 يوم', '1–30 days'), money('d60', '31–60', '31–60 days'), money('d90', '61–90', '61–90 days'), money('over90', 'أكتر من 90', '90+ days')],
    run: async (c) => {
      // Balance today from the supplier ledger, spread over the newest received invoices (oldest debt is paid first).
      // A balance older than any invoice (an opening balance) counts as 90+.
      const today = cairoToday();
      const bal = await c.tx.$queryRaw<{ id: string; owed: Prisma.Decimal }[]>`
        SELECT l."supplierId" AS id, SUM(l.credit - l.debit) AS owed FROM journal_lines l JOIN ledger_accounts a ON a.id = l."ledgerAccountId"
        WHERE a.code = ${ACCOUNTS.SUPPLIERS} AND l."supplierId" IS NOT NULL GROUP BY 1 HAVING SUM(l.credit - l.debit) > 0`;
      if (!bal.length) return [];
      const ids = bal.map((b) => b.id);
      const invoices = await c.tx.$queryRaw<{ sid: string; amount: Prisma.Decimal; due: Date }[]>`
        SELECT "supplierId" AS sid, "receivedTotal" - "returnedTotal" AS amount, COALESCE("dueDate", "purchaseDate") AS due
        FROM purchase_invoices WHERE "supplierId" = ANY(${ids}::uuid[]) AND status <> 'CANCELLED' AND "receivedTotal" - "returnedTotal" > 0
        ORDER BY COALESCE("dueDate", "purchaseDate") DESC, "createdAt" DESC`;
      const sup = new Map((await c.tx.supplier.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, name: true } })).map((s) => [s.id, s]));
      const t = Date.parse(`${today}T00:00:00Z`);
      const bucket = (due: Date | null) => {
        if (!due) return 'over90';
        const late = Math.round((t - due.getTime()) / 86_400_000);
        return late <= 0 ? 'notDue' : late <= 30 ? 'd30' : late <= 60 ? 'd60' : late <= 90 ? 'd90' : 'over90';
      };
      return bal
        .map((b) => {
          const out: Record<string, Prisma.Decimal> = { notDue: D(0), d30: D(0), d60: D(0), d90: D(0), over90: D(0) };
          let left = D(b.owed);
          for (const inv of invoices.filter((x) => x.sid === b.id)) {
            if (left.lte(0)) break;
            const part = Prisma.Decimal.min(left, inv.amount);
            out[bucket(inv.due)] = out[bucket(inv.due)]!.plus(part);
            left = left.minus(part);
          }
          if (left.gt(0)) out.over90 = out.over90!.plus(left);
          const s = sup.get(b.id);
          return { _link: `/suppliers/${b.id}`, code: s?.code ?? null, name: s?.name ?? '—', balance: m(b.owed), notDue: m(out.notDue), d30: m(out.d30), d60: m(out.d60), d90: m(out.d90), over90: m(out.over90) } as Row;
        })
        .sort((a, b) => Number(b.over90) - Number(a.over90) || Number(b.balance) - Number(a.balance));
    },
  },
  {
    key: 'suppliers.balances',
    group: 'purchasing',
    ar: 'أرصدة الموردين وحركتها',
    en: 'Supplier balances',
    permissions: ['suppliers.manage'],
    filters: ['range'],
    columns: [col('code', 'الكود', 'Code', 'text'), col('name', 'المورد', 'Supplier', 'text'), money('opening', 'رصيد أول المدة', 'Opening'), money('purchases', 'مشتريات (دائن)', 'Purchases (credit)'), money('payments', 'مدفوعات ومرتجعات (مدين)', 'Payments & returns (debit)'), money('closing', 'المستحق للمورد', 'Owed to supplier')],
    run: async (c) => {
      const rows = await ledgerBy(c, ACCOUNTS.SUPPLIERS, 'supplierId');
      const sup = new Map((await c.tx.supplier.findMany({ where: { id: { in: rows.map((r) => r.id) } }, select: { id: true, code: true, name: true } })).map((s) => [s.id, s]));
      return rows
        .map((r) => {
          const opening = D(r.before).negated();
          const closing = opening.plus(r.cr).minus(r.dr);
          const s = sup.get(r.id);
          return { _link: `/suppliers/${r.id}`, code: s?.code ?? null, name: s?.name ?? '—', opening: m(opening), purchases: m(r.cr), payments: m(r.dr), closing: m(closing) } as Row;
        })
        .sort((a, b) => Number(b.closing) - Number(a.closing));
    },
  },
  {
    key: 'shipping.ordersByStatus',
    group: 'shipping',
    ar: 'الأوردرات حسب الحالة',
    en: 'Orders by status',
    permissions: ['shipping.manage'],
    filters: ['range', 'branch'],
    columns: [col('status', 'الحالة', 'Status', 'text'), count('orders', 'الأوردرات', 'Orders'), money('total', 'الإجمالي', 'Total'), money('cod', 'مستحق التحصيل', 'COD due')],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ st: string; n: bigint; total: Prisma.Decimal; cod: Prisma.Decimal }[]>`
        SELECT o.status::text AS st, COUNT(*)::bigint AS n, SUM(o."grandTotal") AS total, SUM(o."codDue") AS cod
        FROM shipping_orders o WHERE o."createdAt" >= ${c.start} AND o."createdAt" < ${c.end} ${c.branch(Prisma.sql`o."branchId"`)} GROUP BY 1 ORDER BY 2 DESC`;
      const names: Record<string, string> = { NEW: 'جديد', CONFIRMED: 'مؤكد', PREPARING: 'قيد التجهيز', READY_TO_SHIP: 'جاهز للشحن', SHIPPED: 'تم الشحن', OUT_FOR_DELIVERY: 'خارج للتوصيل', DELIVERED: 'تم التسليم', CONFLICT: 'تعارض', REJECTED: 'رفض الاستلام', RETURNED_FULL: 'مرتجع كامل', RETURNED_PARTIAL: 'مرتجع جزئي', CANCELLED: 'ملغي' };
      return rows.map((r) => ({ status: names[r.st] ?? r.st, orders: i(r.n), total: m(r.total), cod: m(r.cod) }));
    },
  },
  {
    key: 'shipping.carriers',
    group: 'shipping',
    ar: 'أرصدة شركات الشحن',
    en: 'Carrier balances',
    permissions: ['shipping.manage'],
    filters: ['range'],
    columns: [col('name', 'الشركة', 'Carrier', 'text'), money('codOpening', 'مستحق أول المدة', 'COD owed (opening)'), money('delivered', 'تحصيل جديد', 'New COD'), money('settled', 'تمت تسويته', 'Settled'), money('codDue', 'مستحق على الشركة', 'COD owed'), money('goods', 'بضاعة لديها (بالتكلفة)', 'Goods held (cost)', { profit: true })],
    run: async (c) => {
      const cod = await ledgerBy(c, ACCOUNTS.CARRIER_RECEIVABLES, 'shippingCompanyId');
      const goods = await ledgerBy(c, ACCOUNTS.GOODS_WITH_CARRIERS, 'shippingCompanyId');
      const ids = [...new Set([...cod.map((x) => x.id), ...goods.map((x) => x.id)])];
      const names = new Map((await c.tx.shippingCompany.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((s) => [s.id, s.name]));
      return ids.map((id) => {
        const a = cod.find((x) => x.id === id);
        const g = goods.find((x) => x.id === id);
        const open = D(a?.before ?? 0);
        return { name: names.get(id) ?? '—', codOpening: m(open), delivered: m(a?.dr ?? 0), settled: m(a?.cr ?? 0), codDue: m(open.plus(a?.dr ?? 0).minus(a?.cr ?? 0)), goods: m(D(g?.before ?? 0).plus(g?.dr ?? 0).minus(g?.cr ?? 0)) } as Row;
      });
    },
  },
  {
    key: 'shipping.byGovernorate',
    group: 'shipping',
    ar: 'الأوردرات حسب المحافظة',
    en: 'Orders by governorate',
    permissions: ['shipping.manage'],
    filters: ['range', 'branch'],
    chart: { type: 'bar', x: 'governorate', y: 'orders' },
    columns: [col('governorate', 'المحافظة', 'Governorate', 'text'), count('orders', 'الأوردرات', 'Orders'), count('delivered', 'تم التسليم', 'Delivered'), count('returned', 'رفض/مرتجع', 'Refused/returned'), col('deliveryRate', 'نسبة التسليم %', 'Delivery rate %', 'percent'), money('total', 'الإجمالي', 'Total')],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ g: string; n: bigint; del: bigint; ret: bigint; total: Prisma.Decimal }[]>`
        SELECT o.governorate AS g, COUNT(*)::bigint AS n,
          COUNT(*) FILTER (WHERE o.status IN ('DELIVERED', 'RETURNED_PARTIAL'))::bigint AS del,
          COUNT(*) FILTER (WHERE o.status IN ('REJECTED', 'RETURNED_FULL'))::bigint AS ret, SUM(o."grandTotal") AS total
        FROM shipping_orders o WHERE o."createdAt" >= ${c.start} AND o."createdAt" < ${c.end} AND o.status <> 'CANCELLED' ${c.branch(Prisma.sql`o."branchId"`)}
        GROUP BY 1 ORDER BY 2 DESC`;
      return rows.map((r) => ({ governorate: r.g, orders: i(r.n), delivered: i(r.del), returned: i(r.ret), deliveryRate: pct(D(i(r.del)), D(i(r.del) + i(r.ret))), total: m(r.total) }));
    },
  },
  {
    key: 'hr.payroll',
    group: 'hr',
    ar: 'المرتبات حسب الموظف',
    en: 'Payroll by employee',
    permissions: ['hr.payroll.manage'],
    filters: ['range', 'branch'],
    columns: [col('month', 'الشهر', 'Month', 'text'), col('name', 'الموظف', 'Employee', 'text'), money('base', 'الأساسي', 'Base'), money('additions', 'الإضافات', 'Additions'), money('deductions', 'الخصومات', 'Deductions'), money('net', 'الصافي', 'Net'), col('status', 'الحالة', 'Status', 'text')],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ month: string; eid: string; name: string; b: Prisma.Decimal; a: Prisma.Decimal; d: Prisma.Decimal; n: Prisma.Decimal; st: string; paid: Date | null }[]>`
        SELECT r.month, e.id AS eid, e.name, l."baseSalary" AS b, l.additions AS a, l.deductions AS d, l."netPay" AS n, r.status::text AS st, l."paidAt" AS paid
        FROM payroll_lines l JOIN payroll_runs r ON r.id = l."runId" JOIN employees e ON e.id = l."employeeId"
        WHERE r.month BETWEEN ${c.f.from.slice(0, 7)} AND ${c.f.to.slice(0, 7)} ${c.branch(Prisma.sql`r."branchId"`)} ORDER BY r.month DESC, e.code`;
      return rows.map((r) => ({ _link: `/employees/${r.eid}`, month: r.month, name: r.name, base: m(r.b), additions: m(r.a), deductions: m(r.d), net: m(r.n), status: r.st === 'DRAFT' ? 'مسودة' : r.paid ? 'مصروف' : 'معتمد' }));
    },
  },
  {
    key: 'hr.attendance',
    group: 'hr',
    ar: 'ملخص الحضور',
    en: 'Attendance summary',
    permissions: ['hr.employees.manage'],
    filters: ['range', 'branch'],
    columns: [col('name', 'الموظف', 'Employee', 'text'), count('present', 'حضور', 'Present'), count('absent', 'غياب', 'Absent'), count('leave', 'إجازة', 'Leave'), count('annual', 'إجازة سنوية', 'Annual leave'), count('late', 'دقائق التأخير', 'Late minutes'), count('overtime', 'دقائق الإضافي', 'Overtime minutes')],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ id: string; name: string; p: bigint; a: bigint; l: bigint; an: bigint; late: bigint; ot: bigint }[]>`
        SELECT e.id, e.name, COUNT(*) FILTER (WHERE t.status = 'PRESENT')::bigint AS p, COUNT(*) FILTER (WHERE t.status = 'ABSENT')::bigint AS a,
          COUNT(*) FILTER (WHERE t.status = 'LEAVE')::bigint AS l, COUNT(*) FILTER (WHERE t.status = 'ANNUAL_LEAVE')::bigint AS an, SUM(t."lateMinutes")::bigint AS late, SUM(t."overtimeMinutes")::bigint AS ot
        FROM attendance t JOIN employees e ON e.id = t."employeeId"
        WHERE t."workDate" BETWEEN ${c.f.from}::date AND ${c.f.to}::date ${c.branch(Prisma.sql`e."branchId"`)} GROUP BY 1, 2 ORDER BY 2`;
      return rows.map((r) => ({ _link: `/employees/${r.id}`, name: r.name, present: i(r.p), absent: i(r.a), leave: i(r.l), annual: i(r.an), late: i(r.late), overtime: i(r.ot) }));
    },
  },
  {
    key: 'hr.leaveBalances',
    group: 'hr',
    ar: 'أرصدة الإجازات السنوية',
    en: 'Annual leave balances',
    permissions: ['hr.employees.manage'],
    filters: ['range', 'branch'],
    columns: [col('code', 'الكود', 'Code', 'int'), col('name', 'الموظف', 'Employee', 'text'), col('year', 'السنة', 'Year', 'int'), count('entitlement', 'المستحق', 'Entitled'), count('taken', 'المأخوذ', 'Taken'), count('remaining', 'المتبقي', 'Remaining')],
    run: async (c) => {
      // The year of the "to" date; current employees plus anyone who took leave that year.
      const year = Number(c.f.to.slice(0, 4));
      const row = await c.tx.setting.findUnique({ where: { key: 'payroll.rules' } });
      const parsed = SETTINGS['payroll.rules'].schema.safeParse(row?.value);
      const days = parsed.success ? parsed.data.annualLeaveDays : SETTINGS['payroll.rules'].default.annualLeaveDays;
      const employees = await c.tx.$queryRaw<{ id: string; code: number; name: string; hireDate: Date; annualLeaveDays: number | null }[]>`
        SELECT e.id, e.code, e.name, e."hireDate", e."annualLeaveDays" FROM employees e
        WHERE (e.status <> 'TERMINATED' OR EXISTS (SELECT 1 FROM attendance t WHERE t."employeeId" = e.id AND t.status = 'ANNUAL_LEAVE' AND EXTRACT(YEAR FROM t."workDate") = ${year}))
          AND EXTRACT(YEAR FROM e."hireDate") <= ${year} ${c.branch(Prisma.sql`e."branchId"`)} ORDER BY e.code`;
      const out: Row[] = [];
      for (const e of employees) {
        const b = await leaveBalance(c.tx, e, year, days);
        out.push({ _link: `/employees/${e.id}`, code: e.code, name: e.name, year, ...b });
      }
      return out;
    },
  },
  {
    key: 'hr.advances',
    group: 'hr',
    ar: 'سلف الموظفين',
    en: 'Employee advances',
    permissions: ['hr.payroll.manage'],
    filters: ['range'],
    columns: [col('name', 'الموظف', 'Employee', 'text'), money('opening', 'رصيد أول المدة', 'Opening'), money('given', 'سلف اتصرفت', 'Advanced'), money('recovered', 'اتخصمت من المرتب', 'Recovered'), money('closing', 'الباقي على الموظف', 'Outstanding')],
    run: async (c) => {
      const rows = await ledgerBy(c, ACCOUNTS.EMPLOYEE_ADVANCES, 'employeeId');
      const names = new Map((await c.tx.employee.findMany({ where: { id: { in: rows.map((r) => r.id) } }, select: { id: true, name: true } })).map((e) => [e.id, e.name]));
      return rows
        .map((r) => {
          const opening = D(r.before ?? 0);
          const closing = opening.plus(r.dr ?? 0).minus(r.cr ?? 0);
          return { _link: `/employees/${r.id}`, name: names.get(r.id) ?? '—', opening: m(opening), given: m(r.dr), recovered: m(r.cr), closing: m(closing) } as Row;
        })
        .filter((r) => Number(r.opening) || Number(r.given) || Number(r.recovered) || Number(r.closing))
        .sort((a, b) => Number(b.closing) - Number(a.closing));
    },
  },
  {
    key: 'hr.employeeExpenses',
    group: 'hr',
    ar: 'مصروفات على الموظفين',
    en: 'Expenses by employee',
    permissions: ['finance.expenses.approve'],
    filters: ['range', 'branch'],
    columns: [col('name', 'الموظف', 'Employee', 'text'), count('count', 'عدد المصروفات', 'Expenses'), money('total', 'الإجمالي', 'Total'), col('categories', 'التصنيفات', 'Categories', 'text')],
    run: async (c) => {
      const rows = await c.tx.$queryRaw<{ id: string; name: string; n: bigint; total: Prisma.Decimal; cats: string }[]>`
        SELECT e.id, e.name, COUNT(*)::bigint AS n, SUM(x.amount) AS total, STRING_AGG(DISTINCT c."nameAr", '، ') AS cats
        FROM expenses x JOIN employees e ON e.id = x."employeeId" JOIN expense_categories c ON c.id = x."categoryId"
        WHERE x.approval = 'APPROVED' AND x."expenseDate" BETWEEN ${c.f.from}::date AND ${c.f.to}::date ${c.branch(Prisma.sql`x."branchId"`)}
        GROUP BY 1, 2 ORDER BY 4 DESC`;
      return rows.map((r) => ({ _link: `/employees/${r.id}`, name: r.name, count: i(r.n), total: m(r.total), categories: r.cats }));
    },
  },

];

