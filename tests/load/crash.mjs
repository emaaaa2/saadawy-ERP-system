// Failure scenarios (phase 18): the server dies, the database drops every connection — in the middle of sales.
// Six cashiers keep selling; a request that fails is retried with the SAME idempotency key (what the POS does).
// Afterwards every intended sale must exist exactly once, with nothing half-written and the books intact.
//
//   node tests/load/crash.mjs [--keep]
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildApi, Client, dropDatabase, freshDatabase, makeUser, psql, ROOT, setupOwner, startApi } from '../support/stack.mjs';

const KEEP = process.argv.includes('--keep');
const DB = 'saadawy_test_crash';
const PORT = 3500;
const URL_ = `http://127.0.0.1:${PORT}`;
const SALES_PER_CASHIER = 40;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

freshDatabase(DB);
const main = buildApi('crash');
let api = await startApi({ main, port: PORT, database: DB, name: 'crash' });
const owner = await setupOwner(URL_);
await owner.ok(owner.put('/backups/policy', { value: { ...(await owner.ok(owner.get('/backups/status'))).policy, enabled: false } }));
const hot = [];
for (let i = 0; i < 20; i++) {
  const p = await owner.ok(owner.post('/products', { nameAr: `صنف الأعطال ${i}`, purchaseCost: '30', salePrice: String(60 + i * 5), variants: [{ openingStock: [{ quantity: 10_000 }] }] }));
  hot.push({ variantId: p.variants[0].id, price: 60 + i * 5 });
}
const CASH = (await owner.ok(owner.get('/pos/payment-methods'))).find((m) => m.kind === 'CASH').id;
const cashiers = [];
for (let i = 0; i < 6; i++) {
  const c = await makeUser(owner, URL_, `crash${i}`, 'CASHIER');
  c.deviceId = (await owner.ok(owner.post('/devices', { code: `K${i}`, name: `كاشير ${i}` }))).id;
  await c.ok(c.post('/shifts/open', { countedCash: '0' }));
  cashiers.push(c);
}

/** One sale, retried with the same key until the server confirms it. */
const outcomes = { attempts: 0, networkErrors: 0, serverErrors: {}, replays: 0 };
async function sellOnce(c, key, body) {
  for (let attempt = 0; attempt < 400; attempt++) {
    outcomes.attempts++;
    try {
      const r = await c.post('/pos/invoices', body, { 'Idempotency-Key': key });
      if (r.status === 200 || r.status === 201) {
        if (attempt > 0) outcomes.replays++;
        return r.body;
      }
      const k = `${r.status} ${r.body?.error?.code ?? ''}`.trim();
      outcomes.serverErrors[k] = (outcomes.serverErrors[k] ?? 0) + 1;
      if (r.status < 500 && r.status !== 409 && r.status !== 429) throw new Error(`rejected: ${k} ${JSON.stringify(r.body).slice(0, 300)}`);
    } catch (e) {
      if (String(e.message).startsWith('rejected')) throw e;
      outcomes.networkErrors++;
    }
    await sleep(150);
  }
  throw new Error(`sale ${key} never confirmed`);
}

const done = [];
async function cashierRun(c, n) {
  for (let i = 0; i < n; i++) {
    const item = hot[Math.floor(Math.random() * hot.length)];
    const key = randomUUID();
    const inv = await sellOnce(c, key, { lines: [{ variantId: item.variantId, quantity: 1 }], payments: [{ methodId: CASH, amount: item.price.toFixed(2) }] });
    done.push({ key, number: inv.number, id: inv.id, variantId: item.variantId, price: item.price });
  }
}

// ── scenario 1: the server process is killed (power cut) and comes back ──
log('scenario 1: hard kill of the API during sales');
const s1 = Promise.all(cashiers.map((c) => cashierRun(c, SALES_PER_CASHIER / 2)));
await sleep(2500);
log('  kill');
await api.kill();
await sleep(3000);
api = await startApi({ main, port: PORT, database: DB, name: 'crash' });
log('  restarted');
await s1;
const after1 = done.length;

// ── scenario 2: the database cuts every connection, twice ──
log('scenario 2: database drops all connections during sales');
const s2 = Promise.all(cashiers.map((c) => cashierRun(c, SALES_PER_CASHIER / 2)));
for (const wait of [1500, 2500]) {
  await sleep(wait);
  const n = psql(`SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE datname = '${DB}' AND pid <> pg_backend_pid();`);
  log(`  terminated ${n} connections`);
}
await s2;

// ── checks ──
log('checks');
const q = (sql) => psql(sql, DB);
const checks = {};
const expected = cashiers.length * SALES_PER_CASHIER;
checks.everySaleConfirmed = { expected, confirmed: done.length, pass: done.length === expected };
const posted = Number(q(`SELECT count(*) FROM sales_invoices WHERE status = 'POSTED'`));
checks.exactlyOnceInDatabase = { posted, pass: posted === expected };
const keys = done.map((d) => `'${d.key}'`).join(',');
const perKey = Number(q(`SELECT count(*) FROM sales_invoices WHERE "idempotencyKey" IN (${keys})`));
checks.oneInvoicePerKey = { invoicesForKeys: perKey, pass: perKey === expected };
checks.sameNumberOnReplay = { distinctNumbers: new Set(done.map((d) => d.number)).size, pass: new Set(done.map((d) => d.number)).size === expected };
const orphans = Number(q(`SELECT count(*) FROM sales_invoices i WHERE i.status = 'POSTED' AND (NOT EXISTS (SELECT 1 FROM sales_items l WHERE l."invoiceId" = i.id) OR NOT EXISTS (SELECT 1 FROM payments p WHERE p."invoiceId" = i.id))`));
const drafts = Number(q(`SELECT count(*) FROM sales_invoices WHERE status = 'DRAFT'`));
checks.nothingHalfWritten = { postedWithoutLinesOrPayments: orphans, leftoverDrafts: drafts, pass: orphans === 0 && drafts === 0 };
const maxSeq = Number(q(`SELECT coalesce(max(substring(number from '(\\d+)$')::int), 0) FROM sales_invoices WHERE number IS NOT NULL`));
checks.numbersGapless = { highest: maxSeq, pass: maxSeq === expected };
const sold = new Map();
for (const d of done) sold.set(d.variantId, (sold.get(d.variantId) ?? 0) + 1);
const bal = new Map(q(`SELECT "variantId", sum("onHand") FROM inventory_balances GROUP BY 1`).split('\n').filter(Boolean).map((l) => l.split('|')).map(([v, n]) => [v, Number(n)]));
const wrong = hot.filter((h) => bal.get(h.variantId) !== 10_000 - (sold.get(h.variantId) ?? 0)).length;
checks.stockExact = { mismatches: wrong, pass: wrong === 0 };
const [d, c] = q(`SELECT sum(debit), sum(credit) FROM journal_lines`).split('|');
checks.ledgerBalanced = { debit: d, credit: c, pass: d === c };
const cash = done.reduce((s, x) => s + x.price, 0);
const tills = Number(q(`SELECT coalesce(sum(balance), 0) FROM financial_accounts`));
checks.tillsEqualSales = { sales: cash.toFixed(2), tills: tills.toFixed(2), pass: Math.abs(cash - tills) < 0.005 };
const inv = q(`SELECT (SELECT coalesce(sum(jl.debit - jl.credit), 0) FROM journal_lines jl JOIN ledger_accounts a ON a.id = jl."ledgerAccountId" WHERE a.code = '1200'),
  (SELECT coalesce(sum(b."onHand" * v."avgCost"), 0) FROM inventory_balances b JOIN product_variants v ON v.id = b."variantId")`).split('|');
checks.inventoryAccountEqualsStockValue = { ledger1200: inv[0], stockValue: Number(inv[1]).toFixed(2), pass: Math.abs(Number(inv[0]) - Number(inv[1])) < 0.01 };
// Sessions live in the database: the cashiers kept working after the restart without signing in again.
checks.sessionsSurviveRestart = { pass: (await cashiers[0].get('/auth/me')).status === 200 };
const audit = await owner.get('/audit-logs/verify');
// While the connections were cut the server must say "retry" (503), never a generic 500.
checks.noUnexpectedServerErrors = { serverErrors: outcomes.serverErrors, pass: !Object.keys(outcomes.serverErrors).some((k) => k.startsWith('500')) };
checks.auditChainIntact = { brokenAtId: audit.body?.brokenAtId ?? null, pass: audit.status === 200 && audit.body.brokenAtId === null };
console.table(Object.fromEntries(Object.entries(checks).map(([k, v]) => [k, v.pass])));
log('outcomes', JSON.stringify(outcomes), `scenario 1 sales: ${after1}`);

const report = { at: new Date().toISOString(), cashiers: cashiers.length, salesPerCashier: SALES_PER_CASHIER, outcomes, checks, connectionResetsRetried: Client.resets, pass: Object.values(checks).every((x) => x.pass) };
mkdirSync(resolve(ROOT, '.local/suite-logs'), { recursive: true });
writeFileSync(resolve(ROOT, '.local/suite-logs/crash-report.json'), JSON.stringify(report, null, 2));
log(report.pass ? 'CRASH TEST PASSED' : 'CRASH TEST FAILED', '→ .local/suite-logs/crash-report.json');
await api.kill();
if (!KEEP) dropDatabase(DB);
process.exit(report.pass ? 0 : 1);
