#!/usr/bin/env node
/**
 * Reads the live website data (READ ONLY) into .local/website-import/ for `import-website`.
 *
 *   node scripts/website-pull.mjs <path-to-saadawy-store-repo>
 *
 * - Uses the website's own .env (SUPABASE_URL + SUPABASE_SERVICE_KEY) on this machine; keys are never printed or copied.
 * - Only SELECTs: products, product_variants, store_settings. Nothing on the website is changed.
 * - Downloads the photos of products the store marks as having a photo (public storage URLs), so the ERP works offline.
 */
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const site = process.argv[2];
if (!site || !existsSync(join(site, '.env'))) {
  console.error('Usage: node scripts/website-pull.mjs <path-to-saadawy-store-repo>  (the folder that has the website .env)');
  process.exit(1);
}
const out = join(root, '.local', 'website-import');
const imagesDir = join(out, 'images');
mkdirSync(imagesDir, { recursive: true });

const env = Object.fromEntries(
  readFileSync(join(site, '.env'), 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.includes('=') && !l.trimStart().startsWith('#'))
    .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '')]),
);
if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
  console.error('The website .env has no SUPABASE_URL / SUPABASE_SERVICE_KEY');
  process.exit(1);
}
const require = createRequire(join(site, 'package.json'));
const { createClient } = require('@supabase/supabase-js');
const db = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_KEY, { auth: { persistSession: false } });

// Page by the primary key: it is unique, so pages never overlap or skip rows. (Paging by created_at did: 1,544 products
// share one timestamp from a bulk import, and rows came back twice while others were missed.)
async function all(table) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from(table).select('*').order('id', { ascending: true }).range(from, from + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    rows.push(...data);
    if (data.length < 1000) return rows;
  }
}

const products = await all('products');
const variants = await all('product_variants');
const { data: settings, error } = await db.from('store_settings').select('data').limit(1);
if (error) throw new Error(`store_settings: ${error.message}`);

// Category / subcategory names: the store's saved settings, else the website's defaults.
const readLabels = (file) => {
  const p = join(site, file);
  if (!existsSync(p)) return {};
  return Object.fromEntries([...readFileSync(p, 'utf8').matchAll(/^\s*([a-z-]+):\s*'([^']*)'/gm)].map((m) => [m[1], m[2]]));
};
const subDefaults = {};
const subFile = join(site, 'shared/utils/subcategories.ts');
if (existsSync(subFile)) {
  let current = null;
  for (const line of readFileSync(subFile, 'utf8').split(/\r?\n/)) {
    const cat = line.match(/^ {2}([a-z-]+): \[/);
    if (cat) current = subDefaults[cat[1]] = [];
    const item = line.match(/value: '([^']+)', label: '([^']+)', labelAr: '([^']+)'/);
    if (item && current) current.push({ value: item[1], label: item[2], labelAr: item[3] });
  }
}
const labels = { categoriesAr: readLabels('i18n/locales/ar/categories.ts'), categoriesEn: readLabels('i18n/locales/en/categories.ts'), subcategoryDefaults: subDefaults };

// Photos: only where the store says a photo exists (the other URLs point at files that were never uploaded).
const urls = new Set();
for (const p of products) {
  if (!p.has_photo) continue;
  for (const u of p.images?.length ? p.images : p.image ? [p.image] : []) urls.add(u);
}
for (const v of variants) if (v.image) urls.add(v.image);
const fileOf = (u) => decodeURIComponent(new URL(u).pathname.split('/').pop()).replace(/[^\w.-]/g, '_');
const list = [...urls];
let done = 0;
let failed = 0;
let skipped = 0;
async function worker() {
  while (list.length) {
    const u = list.pop();
    const target = join(imagesDir, fileOf(u));
    if (existsSync(target)) {
      skipped++;
      continue;
    }
    try {
      const res = await fetch(u);
      if (!res.ok) throw new Error(String(res.status));
      writeFileSync(target, Buffer.from(await res.arrayBuffer()));
      done++;
    } catch {
      failed++;
    }
    if ((done + failed) % 200 === 0) console.log(`  photos: ${done} downloaded, ${failed} failed…`);
  }
}
await Promise.all(Array.from({ length: 8 }, worker));

writeFileSync(join(out, 'site-data.json'), JSON.stringify({ pulledAt: new Date().toISOString(), products, variants, settings: settings?.[0]?.data ?? null, labels }));
console.log(`products ${products.length}, variants ${variants.length}, photos: ${done} new, ${skipped} already here, ${failed} failed`);
console.log(`saved to ${out}`);
