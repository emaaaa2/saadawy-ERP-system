// Load test (phase 18). Measures the requirement targets (REQUIREMENTS.md §4) with 6 and then 30 simultaneous
// cashiers on a catalogue of 100,000 variants, then checks that nothing was lost, doubled or unbalanced.
//
//   node tests/load/load.mjs [--seconds 30] [--keep]
//
// Runs against its own throwaway database (saadawy_test_load) and API instance on port 3400.
import { randomUUID } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { buildApi, Client, dbUrl, dropDatabase, freshDatabase, makeUser, percentile, psql, ROOT, setupOwner, startApi } from '../support/stack.mjs';

const args = process.argv.slice(2);
const SECONDS = Number(args[args.indexOf('--seconds') + 1]) || 30;
const KEEP = args.includes('--keep');
const DB = 'saadawy_test_load';
const PORT = 3400;
const URL_ = `http://127.0.0.1:${PORT}`;
const CATALOGUE = 100_000;
const HOT = 300;
const TARGETS = { lookup: 150, search: 300, invoice: 500 }; // p95, ms

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ── seed ──────────────────────────────────────────────────────────────
log('fresh database + API build');
freshDatabase(DB);
const main = buildApi('load');
let api = await startApi({ main, port: PORT, database: DB, name: 'load' });
const owner = await setupOwner(URL_);
await owner.ok(owner.put('/backups/policy', { value: { ...(await owner.ok(owner.get('/backups/status'))).policy, enabled: false } }));

log(`seeding ${CATALOGUE.toLocaleString()} catalogue variants (SQL)`);
const words1 = ['كريم', 'سيروم', 'غسول', 'تونر', 'ماسك', 'لوشن', 'شامبو', 'بلسم', 'زيت', 'مقشر', 'واقي شمس', 'روج', 'ماسكرا', 'كونسيلر', 'بودرة', 'عطر', 'مزيل عرق', 'جل', 'صابون', 'بخاخ'];
const words2 = ['مرطب', 'مفتح', 'للبشرة الدهنية', 'للبشرة الجافة', 'بالألوفيرا', 'بفيتامين سي', 'بالكولاجين', 'بالنياسيناميد', 'بالريتينول', 'بالعسل', 'بالأرجان', 'بالفحم', 'للشعر', 'للأطفال', 'رجالي', 'حريمي', 'مات', 'لامع', 'طبيعي', 'مضاد للتجاعيد'];
const sqlArr = (a) => `ARRAY[${a.map((w) => `'${w}'`).join(',')}]`;
psql(
  `
INSERT INTO products (id, code, "nameAr", "nameEn", "salePrice", "updatedAt")
SELECT gen_random_uuid(), 300000 + g,
       (${sqlArr(words1)})[1 + g % 20] || ' ' || (${sqlArr(words2)})[1 + (g / 20) % 20] || ' ' || (50 + g % 450) || ' مل رقم ' || g,
       'Item ' || g, 50 + (g % 400), now()
FROM generate_series(1, ${CATALOGUE}) g;
INSERT INTO product_variants (id, "productId", seq, "isDefault", "updatedAt")
SELECT gen_random_uuid(), p.id, 0, true, now() FROM products p WHERE p.code > 300000;
INSERT INTO product_barcodes (id, "variantId", value, kind)
SELECT gen_random_uuid(), v.id, p.code::text, 'INTERNAL' FROM product_variants v JOIN products p ON p.id = v."productId" WHERE p.code > 300000;
ANALYZE products; ANALYZE product_variants; ANALYZE product_barcodes;`,
  DB,
);

log(`creating ${HOT} stocked products through the API (opening stock + journal)`);
const hot = [];
for (let i = 0; i < HOT; i++) {
  const price = 40 + (i % 60) * 5;
  const p = await owner.ok(owner.post('/products', { nameAr: `صنف تجربة الحمل ${i}`, purchaseCost: String(price / 2), salePrice: String(price), variants: [{ openingStock: [{ quantity: 100_000 }] }] }));
  hot.push({ variantId: p.variants[0].id, price, code: p.code });
}
const methods = await owner.ok(owner.get('/pos/payment-methods'));
const CASH = methods.find((m) => m.kind === 'CASH').id;

async function makeCashiers(n, offset) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const name = `cashier${offset + i}`;
    const c = await makeUser(owner, URL_, name, 'CASHIER');
    const dev = await owner.ok(owner.post('/devices', { code: `L${offset + i}`, name: `جهاز ${offset + i}` }));
    c.deviceId = dev.id;
    await c.ok(c.post('/shifts/open', { countedCash: '0' }));
    out.push(c);
  }
  return out;
}

// ── run ───────────────────────────────────────────────────────────────
const randomBarcode = () => String(300001 + Math.floor(Math.random() * CATALOGUE));
const terms = ['سيروم', 'فيتامين', 'كريم مرطب', 'بالعسل', 'شامبو', 'واقي', 'مات', '30123', 'روج'];

/**
 * shop = a person at the till serving customers: a scan every 2–5 s, 2–6 items, then payment (one sale about every
 * 25 s per device — still several times a busy shop). The requirement targets are judged here.
 * fast = shorter pauses (1–3 s) and 1–3 items (one sale every ~8 s per device): reported, not judged.
 * stress = no pauses at all: finds the capacity limit and proves nothing breaks at it.
 */
/** What the database sessions of this suite are doing, sampled every 100 ms (lock waits vs running vs idle). */
async function sampleWaits(until) {
  const c = new pg.Client({ connectionString: dbUrl(DB).replace('?schema=public', '') });
  await c.connect();
  const hist = {};
  let samples = 0;
  while (Date.now() < until) {
    const r = await c.query(`SELECT state, wait_event_type, wait_event FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [DB]);
    samples++;
    for (const row of r.rows) {
      const k = row.state === 'active' ? (row.wait_event_type ? `waiting:${row.wait_event_type}/${row.wait_event}` : 'running') : row.state ?? 'other';
      hist[k] = (hist[k] ?? 0) + 1;
    }
    await new Promise((res) => setTimeout(res, 100));
  }
  await c.end();
  return Object.fromEntries(Object.entries(hist).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, +(v / samples).toFixed(2)]));
}

async function phase(label, clients, mode, seconds) {
  const SECONDS = seconds;
  // Pause multiplier on the base 1–3 s between scans: shop ≈ 1.7–5 s, fast = 1–3 s, stress = none.
  const pause = { shop: 1.7, fast: 1 }[mode];
  const think = (a, b) => (pause ? new Promise((r) => setTimeout(r, (a + Math.random() * (b - a)) * pause)) : null);
  const lat = { lookup: [], search: [], invoice: [] };
  const errors = {};
  const sold = [];
  const end = Date.now() + SECONDS * 1000;
  const waits = sampleWaits(end);
  const timed = async (kind, fn) => {
    const t0 = performance.now();
    const r = await fn();
    const ms = performance.now() - t0;
    if (r.status >= 400) {
      const k = `${kind} ${r.status} ${r.body?.error?.code ?? ''}`;
      errors[k] = (errors[k] ?? 0) + 1;
    } else lat[kind].push(ms);
    return r;
  };
  await Promise.all(
    clients.map(async (c) => {
      let n = 0;
      while (Date.now() < end) {
        const count = mode === 'shop' ? 2 + Math.floor(Math.random() * 5) : mode === 'fast' ? 1 + Math.floor(Math.random() * 3) : 2;
        for (let i = 0; i < count; i++) {
          await think(1000, 3000);
          await timed('lookup', () => c.get(`/products/lookup?barcode=${randomBarcode()}`));
          if (mode === 'stress' || ++n % 3 === 0) await timed('search', () => c.get(`/products?q=${encodeURIComponent(terms[Math.floor(Math.random() * terms.length)])}&pageSize=8&status=ACTIVE`));
        }
        await think(1500, 3000);
        const items = Array.from({ length: count }, () => hot[Math.floor(Math.random() * HOT)]).filter((x, i, a) => a.findIndex((y) => y.variantId === x.variantId) === i);
        const total = items.reduce((s, x) => s + x.price, 0);
        const key = randomUUID();
        const r = await timed('invoice', () => c.post('/pos/invoices', { lines: items.map((x) => ({ variantId: x.variantId, quantity: 1 })), payments: [{ methodId: CASH, amount: total.toFixed(2) }] }, { 'Idempotency-Key': key }));
        if (r.status === 201 || r.status === 200) sold.push({ key, number: r.body.number, items });
      }
    }),
  );
  const stats = Object.fromEntries(
    Object.entries(lat).map(([k, v]) => {
      const s = [...v].sort((a, b) => a - b);
      return [k, { n: s.length, p50: Math.round(percentile(s, 50)), p95: Math.round(percentile(s, 95)), p99: Math.round(percentile(s, 99)), max: Math.round(s.at(-1) ?? NaN), target: TARGETS[k], pass: mode !== 'shop' || percentile(s, 95) < TARGETS[k] }];
    }),
  );
  const invoicesPerMin = Math.round((sold.length / SECONDS) * 60);
  const dbSessions = await waits;
  log(`${label}: ${sold.length} invoices (${invoicesPerMin}/min), errors ${JSON.stringify(errors)}`);
  log('  average DB sessions by state:', JSON.stringify(dbSessions));
  console.table(stats);
  return { dbSessions, label, mode, clients: clients.length, seconds: SECONDS, invoices: sold.length, invoicesPerMin, errors, stats, sold };
}

log('cashiers');
const six = await makeCashiers(6, 1);
const results = [];
const more = await makeCashiers(24, 7);
const thirty = [...six, ...more];
results.push(await phase('6 cashiers, shop pace', six, 'shop', SECONDS * 3));
results.push(await phase('30 devices, shop pace', thirty, 'shop', SECONDS * 3));
results.push(await phase('30 devices, fast pace', thirty, 'fast', SECONDS * 2));
results.push(await phase('6 cashiers, no pauses (stress)', six, 'stress', SECONDS));
results.push(await phase('30 devices, no pauses (stress)', thirty, 'stress', SECONDS));

// ── consistency ───────────────────────────────────────────────────────
log('consistency checks');
const sold = results.flatMap((r) => r.sold);
const q = (sql) => psql(sql, DB);
const checks = {};
const posted = Number(q(`SELECT count(*) FROM sales_invoices WHERE status = 'POSTED' AND channel = 'POS'`));
checks.everyAcceptedSaleRecordedOnce = { expected: sold.length, actual: posted, pass: posted === sold.length };
const numbers = Number(q(`SELECT count(DISTINCT number) FROM sales_invoices WHERE number IS NOT NULL`));
const maxSeq = Number(q(`SELECT coalesce(max(substring(number from '(\\d+)$')::int), 0) FROM sales_invoices WHERE number IS NOT NULL`));
checks.invoiceNumbersUniqueAndGapless = { distinct: numbers, highest: maxSeq, pass: numbers === posted && maxSeq === posted };
const soldUnits = new Map();
for (const s of sold) for (const it of s.items) soldUnits.set(it.variantId, (soldUnits.get(it.variantId) ?? 0) + 1);
const balances = new Map(
  q(`SELECT b."variantId", sum(b."onHand") FROM inventory_balances b GROUP BY b."variantId"`)
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('|'))
    .map(([v, n]) => [v, Number(n)]),
);
const wrongStock = hot.filter((h) => balances.get(h.variantId) !== 100_000 - (soldUnits.get(h.variantId) ?? 0));
checks.stockEqualsOpeningMinusSold = { products: HOT, mismatches: wrongStock.length, pass: wrongStock.length === 0 };
const [d, c] = q(`SELECT sum(debit), sum(credit) FROM journal_lines`).split('|');
checks.ledgerBalanced = { debit: d, credit: c, pass: d === c };
const inv = q(`SELECT
  (SELECT coalesce(sum(jl.debit - jl.credit), 0) FROM journal_lines jl JOIN ledger_accounts a ON a.id = jl."ledgerAccountId" WHERE a.code = '1200'),
  (SELECT coalesce(sum(b."onHand" * v."avgCost"), 0) FROM inventory_balances b JOIN product_variants v ON v.id = b."variantId")`).split('|');
checks.inventoryAccountEqualsStockValue = { ledger1200: inv[0], stockValue: Number(inv[1]).toFixed(2), pass: Math.abs(Number(inv[0]) - Number(inv[1])) < 0.01 };
const cashLedger = q(`SELECT coalesce(sum(p.amount), 0) FROM payments p`);
const tills = q(`SELECT coalesce(sum(balance), 0) FROM financial_accounts`);
checks.tillsEqualCashTaken = { payments: cashLedger, tills, pass: Number(cashLedger) === Number(tills) };
console.table(Object.fromEntries(Object.entries(checks).map(([k, v]) => [k, v.pass])));

const report = {
  at: new Date().toISOString(),
  catalogueVariants: CATALOGUE,
  stockedProducts: HOT,
  connectionResetsRetried: Client.resets,
  machine: `${process.platform} ${process.arch}, node ${process.version}`,
  phases: results.map(({ sold: _s, ...r }) => r),
  checks,
  pass:
    results.every((r) => Object.values(r.stats).every((s) => s.pass) && Object.keys(r.errors).every((k) => r.mode !== 'shop' && k.includes('SERVER_BUSY'))) &&
    Object.values(checks).every((c) => c.pass),
};
mkdirSync(resolve(ROOT, '.local/suite-logs'), { recursive: true });
writeFileSync(resolve(ROOT, '.local/suite-logs/load-report.json'), JSON.stringify(report, null, 2));
log(report.pass ? 'LOAD TEST PASSED' : 'LOAD TEST FAILED', '→ .local/suite-logs/load-report.json');

await api.kill();
if (!KEEP) dropDatabase(DB);
process.exit(report.pass ? 0 : 1);
