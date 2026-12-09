// Isolated test stack for the phase-18 suites (browser E2E, load, crash): its own throwaway database, its own API
// build and ports. It never touches the development database or the developer's running servers.
import { execSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

export const ROOT = resolve(import.meta.dirname, '../..');
if (existsSync(resolve(ROOT, '.env'))) process.loadEnvFile(resolve(ROOT, '.env'));

const base = new URL(process.env.TEST_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5433/saadawy_test?schema=public');
/** Same server and user as the test database; a separate database per suite. */
export function dbUrl(name) {
  if (!/^saadawy_test_[a-z0-9_]+$/.test(name)) throw new Error('suite databases must be named saadawy_test_*');
  const u = new URL(base);
  u.pathname = `/${name}`;
  return u.toString();
}

const PG_BIN = [process.env.PG_BIN_DIR, 'C:\\Program Files\\PostgreSQL\\17\\bin', resolve(ROOT, '.local/pgbin/pgsql/bin')].find((d) => d && existsSync(resolve(d, process.platform === 'win32' ? 'psql.exe' : 'psql')));

export function psql(sql, database = 'postgres') {
  if (!PG_BIN) throw new Error('psql not found (set PG_BIN_DIR)');
  return execSync(`"${resolve(PG_BIN, 'psql')}" -h ${base.hostname} -p ${base.port || 5432} -U ${decodeURIComponent(base.username)} -d ${database} -v ON_ERROR_STOP=1 -qAt`, {
    input: sql,
    env: { ...process.env, PGPASSWORD: decodeURIComponent(base.password) },
    encoding: 'utf8',
  }).trim();
}

export const TEXT_CTYPE = process.platform === 'win32' ? 'en-US' : 'C.UTF-8';

/** Drops and recreates the suite database, then applies the real migrations. */
export function freshDatabase(name) {
  dbUrl(name);
  psql(`DROP DATABASE IF EXISTS ${name} WITH (FORCE);`);
  // A Unicode-aware character type: with ctype "C" PostgreSQL treats Arabic letters as non-letters and the trigram
  // indexes cannot serve Arabic searches (see DEPLOYMENT notes). Sorting stays byte order, like before.
  psql(`CREATE DATABASE ${name} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE '${TEXT_CTYPE}';`);
  execSync('npx prisma migrate deploy', { cwd: ROOT, env: { ...process.env, DATABASE_URL: dbUrl(name) }, stdio: 'pipe', timeout: 180_000 });
}

export function dropDatabase(name) {
  dbUrl(name);
  try {
    psql(`DROP DATABASE IF EXISTS ${name} WITH (FORCE);`);
  } catch {
    /* best effort */
  }
}

/** Compiles the API into .local/suite-api-<suite> (the developer's dist/ is left alone; suites never share a build). */
export function buildApi(suite) {
  const out = resolve(ROOT, `.local/suite-api-${suite}`);
  rmSync(out, { recursive: true, force: true });
  execSync(`npx tsc -p tsconfig.build.json --outDir "${out}"`, { cwd: resolve(ROOT, 'apps/api'), stdio: 'pipe', timeout: 300_000 });
  return resolve(out, 'main.js');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(url, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    if (Date.now() > end) throw new Error(`timeout waiting for ${url}`);
    await sleep(300);
  }
}

/** Starts the compiled API on `port` against `database`. Returns a handle that can be killed hard (crash test). */
export async function startApi({ main, port, database, name = 'api', extraEnv = {} }) {
  mkdirSync(resolve(ROOT, '.local/suite-logs'), { recursive: true });
  const log = openSync(resolve(ROOT, `.local/suite-logs/${name}.log`), 'a');
  const child = spawn(process.execPath, [main], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'development',
      PORT: String(port),
      APP_URL: `http://localhost:${port}`,
      DATABASE_URL: dbUrl(database),
      STORAGE_DIR: resolve(ROOT, `.local/suite-storage/${database}`),
      BACKUP_DIR: resolve(ROOT, `.local/suite-backups/${database}/main`),
      BACKUP_SECONDARY_DIR: resolve(ROOT, `.local/suite-backups/${database}/nas`),
      BACKUP_ENCRYPTION_KEY: 'suite-only backup passphrase',
      WEBSITE_ADAPTER: 'fake',
      ...(PG_BIN ? { PG_BIN_DIR: PG_BIN } : {}),
      // Many virtual cashiers sign in from one address.
      LOGIN_MAX_ATTEMPTS_PER_IP: '1000',
      ...extraEnv,
    },
    stdio: ['ignore', log, log],
    windowsHide: true,
  });
  const exited = new Promise((r) => child.once('exit', r));
  await Promise.race([waitFor(`http://127.0.0.1:${port}/api/v1/system/health`), exited.then(() => Promise.reject(new Error(`${name} exited during start — see .local/suite-logs/${name}.log`)))]);
  return {
    child,
    /** Power-cut style: no shutdown hooks, open transactions are cut off. */
    async kill() {
      if (child.exitCode !== null) return;
      if (process.platform === 'win32') execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore' });
      else child.kill('SIGKILL');
      await exited;
    },
  };
}

/** A signed-in client: keeps the session cookie and sends the CSRF header, like the browser does. */
export class Client {
  static resets = 0;
  constructor(baseUrl) {
    this.base = `${baseUrl}/api/v1`;
    this.cookies = new Map();
    this.csrf = '';
    this.deviceId = null;
  }
  headers(extra = {}) {
    const h = { Accept: 'application/json', ...extra };
    if (this.cookies.size) h.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (this.csrf) h['X-CSRF-Token'] = this.csrf;
    if (this.deviceId) h['X-Device-Id'] = this.deviceId;
    return h;
  }
  async req(method, path, body, extra = {}) {
    const send = () =>
      fetch(`${this.base}${path}`, {
        method,
        headers: this.headers(body === undefined ? extra : { 'Content-Type': 'application/json', ...extra }),
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    let res;
    try {
      res = await send();
    } catch (e) {
      // A kept-alive socket the server already closed: the request never reached it. Retry once and count it.
      if (e?.cause?.code !== 'ECONNRESET') throw e;
      Client.resets++;
      res = await send();
    }
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    if (json?.csrfToken) this.csrf = json.csrfToken;
    return { status: res.status, body: json };
  }
  get(p, extra) {
    return this.req('GET', p, undefined, extra);
  }
  post(p, b = {}, extra) {
    return this.req('POST', p, b, extra);
  }
  put(p, b, extra) {
    return this.req('PUT', p, b, extra);
  }
  async ok(promise, expected = [200, 201]) {
    const r = await promise;
    if (!expected.includes(r.status)) throw new Error(`HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 400)}`);
    return r.body;
  }
}

/** Test fixture account (same as the API tests); only ever used on suite databases. */
export const OWNER = { username: 'owner', password: 'Saadawy2026!' };

export async function setupOwner(baseUrl) {
  const c = new Client(baseUrl);
  await c.ok(c.post('/setup', { companyNameAr: 'سعداوي', branchNameAr: 'الفرع الرئيسي', admin: { username: OWNER.username, displayName: 'المالك', password: OWNER.password } }));
  return c;
}

/** Creates a user with one system role, signs them in and completes the forced password change. */
export async function makeUser(admin, baseUrl, username, roleKey, password = 'Final5678pass') {
  const roles = await admin.ok(admin.get('/roles'));
  const branches = await admin.ok(admin.get('/branches'));
  await admin.ok(admin.post('/users', { username, displayName: username, password: 'Temp1234pass', roleIds: [roles.find((r) => r.key === roleKey).id], branchIds: [branches[0].id] }));
  const c = new Client(baseUrl);
  await c.ok(c.post('/auth/login', { username, password: 'Temp1234pass' }), [200]);
  await c.ok(c.post('/auth/change-password', { currentPassword: 'Temp1234pass', newPassword: password }), [200, 201, 204]);
  await c.ok(c.post('/auth/login', { username, password }), [200]);
  return c;
}

export const percentile = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : NaN);
