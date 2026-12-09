// One command for local development:  npm run dev
// 1) dev PostgreSQL (embedded, port 5433)  2) apply migrations  3) API (port 3000)  4) web (port 5173)
// Ctrl+C stops everything.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { networkInterfaces } from 'node:os';

const isWin = process.platform === 'win32';
const children = [];

function log(name, color, text) {
  for (const line of String(text).split(/\r?\n/)) if (line.trim()) console.log(`\x1b[${color}m[${name}]\x1b[0m ${line}`);
}

function run(name, color, command) {
  const child = spawn(command, { shell: true, env: process.env });
  child.stdout.on('data', (d) => log(name, color, d));
  child.stderr.on('data', (d) => log(name, color, d));
  child.on('exit', (code) => {
    if (!stopping) {
      log(name, '31', `stopped (exit ${code}) — stopping everything`);
      stop(1);
    }
  });
  children.push(child);
  return child;
}

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.once('connect', () => (s.destroy(), resolve(true)));
    s.once('error', () => resolve(false));
  });
}

async function waitFor(port, seconds) {
  for (let i = 0; i < seconds * 2; i++) {
    if (await portOpen(port)) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const c of children) {
    if (c.exitCode !== null) continue;
    if (isWin) spawnSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { stdio: 'ignore' });
    else c.kill('SIGINT');
  }
  setTimeout(() => process.exit(code), 1500);
}
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));

// .env for development (never overwrites an existing one).
if (!existsSync('.env')) {
  writeFileSync(
    '.env',
    [
      '# Local development only',
      'NODE_ENV=development',
      'TZ=Africa/Cairo',
      'PORT=3000',
      'APP_URL=http://localhost:5173',
      'DATABASE_URL=postgresql://postgres:postgres@localhost:5433/saadawy_erp?schema=public',
      'TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5433/saadawy_test?schema=public',
      `SESSION_SECRET=dev-only-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}${Date.now()}`,
      '',
    ].join('\n'),
  );
  console.log('Created .env for local development');
}

for (const [port, what] of [
  [3000, 'API'],
  [5173, 'web'],
]) {
  if (await portOpen(port)) {
    console.error(`\x1b[31mPort ${port} (${what}) is already in use — close the other window that is running the app, then try again.\x1b[0m`);
    process.exit(1);
  }
}

// 1) Database (reuse one that is already running).
if (await portOpen(5433)) log('db', '35', 'PostgreSQL already running on 5433');
else {
  run('db', '35', 'node scripts/dev-db.mjs');
  if (!(await waitFor(5433, 90))) {
    log('db', '31', 'PostgreSQL did not start');
    stop(1);
  }
}

// 2) Migrations + shared package build.
log('setup', '33', 'Applying database migrations…');
const mig = spawnSync('npx prisma migrate deploy', { shell: true, encoding: 'utf8' });
log('setup', '33', (mig.stdout || '') + (mig.stderr || ''));
if (mig.status !== 0) stop(1);
if (!existsSync('packages/shared/dist/index.js')) {
  log('setup', '33', 'Building shared package…');
  spawnSync('npm run build -w @saadawy/shared', { shell: true, stdio: 'inherit' });
}

// 3) API and 4) web.
run('api', '36', 'npm run dev -w @saadawy/api');
run('web', '32', 'npm run dev -w @saadawy/web');

if (await waitFor(3000, 120)) {
  const lan = Object.values(networkInterfaces())
    .flat()
    .find((n) => n && n.family === 'IPv4' && !n.internal && /^(192\.168|10\.)/.test(n.address))?.address;
  console.log('\n\x1b[1m\x1b[32m  SAADAWY ERP is running\x1b[0m');
  console.log('  On this computer:   http://localhost:5173');
  if (lan) console.log(`  Other devices (LAN): http://${lan}:5173`);
  console.log('  Stop: Ctrl+C\n');
}

