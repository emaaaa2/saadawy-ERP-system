// Builds the installable package for the master host (phase 19):
//
//   npm run release            → release/SaadawyERP-<version>/
//
// The folder is self-contained (works with no internet in the shop): the API with its production libraries, the web
// app, the database migrations, the Node runtime, Caddy (HTTPS), WinSW (Windows services), the PostgreSQL 17
// installer and the install / update / uninstall / status / client-setup scripts. Copy it to a USB stick.
import { execFileSync, execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const VENDOR = resolve(ROOT, '.local/vendor');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const sha = (() => {
  try {
    return execSync('git rev-parse --short HEAD', { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'nogit';
  }
})();
const stamp = new Date().toISOString().slice(0, 10);
const version = `${pkg.version}+${stamp}.${sha}`;
const OUT = resolve(ROOT, `release/SaadawyERP-${pkg.version}`);
const run = (cmd, cwd = ROOT) => execSync(cmd, { cwd, stdio: 'inherit' });
const log = (m) => console.log(`\n▸ ${m}`);

const need = {
  caddy: join(VENDOR, 'caddy/caddy.zip'),
  winsw: join(VENDOR, 'winsw/WinSW-x64.exe'),
  postgres: join(VENDOR, 'postgresql/postgresql-17.12-1-windows-x64.exe'),
};
for (const [k, p] of Object.entries(need)) if (!existsSync(p)) throw new Error(`missing ${k}: ${p} (see DEPLOYMENT.md → building a release)`);

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

log('shared package');
run('npm run build -w @saadawy/shared');

log('API (TypeScript → JavaScript)');
run(`npx tsc -p tsconfig.build.json --outDir "${join(OUT, 'app/api/dist')}"`, join(ROOT, 'apps/api'));

log('web app (production bundle)');
run(`npx vite build --outDir "${join(OUT, 'app/web')}" --emptyOutDir`, join(ROOT, 'apps/web'));

log('database schema + migrations');
mkdirSync(join(OUT, 'app/api/prisma'), { recursive: true });
cpSync(join(ROOT, 'prisma/schema.prisma'), join(OUT, 'app/api/prisma/schema.prisma'));
cpSync(join(ROOT, 'prisma/migrations'), join(OUT, 'app/api/prisma/migrations'), { recursive: true });

log('production libraries (exact versions in use)');
const apiPkg = JSON.parse(readFileSync(join(ROOT, 'apps/api/package.json'), 'utf8'));
const installed = (name) => JSON.parse(readFileSync(join(ROOT, 'node_modules', name, 'package.json'), 'utf8')).version;
const deps = {};
for (const name of Object.keys(apiPkg.dependencies)) if (name !== '@saadawy/shared') deps[name] = installed(name);
deps['decimal.js'] = installed('decimal.js'); // used by @saadawy/shared
deps.prisma = installed('prisma'); // migrate deploy on the master host
writeFileSync(join(OUT, 'app/api/package.json'), JSON.stringify({ name: 'saadawy-erp-api', version: pkg.version, private: true, dependencies: deps }, null, 2));
run('npm install --omit=dev --no-audit --no-fund --loglevel=error', join(OUT, 'app/api'));
const shared = join(OUT, 'app/api/node_modules/@saadawy/shared');
mkdirSync(shared, { recursive: true });
cpSync(join(ROOT, 'packages/shared/dist'), join(shared, 'dist'), { recursive: true });
cpSync(join(ROOT, 'packages/shared/package.json'), join(shared, 'package.json'));
execFileSync(process.execPath, [join(OUT, 'app/api/node_modules/prisma/build/index.js'), 'generate', '--schema', join(OUT, 'app/api/prisma/schema.prisma')], { stdio: 'inherit', cwd: join(OUT, 'app/api') });

log('runtime: Node, Caddy, WinSW');
mkdirSync(join(OUT, 'runtime'), { recursive: true });
cpSync(process.execPath, join(OUT, 'runtime/node.exe'));
// Windows' own bsdtar (GNU tar from Git would read "C:" as a remote host).
const tar = process.platform === 'win32' ? `"${join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'tar.exe')}"` : 'tar';
execSync(`${tar} -xf "${need.caddy}" -C "${join(OUT, 'runtime')}" caddy.exe`);
cpSync(need.winsw, join(OUT, 'runtime/winsw.exe'));
mkdirSync(join(OUT, 'installers'), { recursive: true });
cpSync(need.postgres, join(OUT, 'installers/postgresql-17.12-1-windows-x64.exe'));

log('install scripts');
cpSync(join(ROOT, 'deploy/windows'), OUT, { recursive: true });
// The guides travel with the program (USB stick in the shop).
for (const doc of ['USER_GUIDE.md', 'DEPLOYMENT.md']) cpSync(join(ROOT, doc), join(OUT, doc));
writeFileSync(join(OUT, 'VERSION'), `${version}\nnode ${process.version}\n`);

const size = (p) => (statSync(p).isDirectory() ? readdirSync(p).reduce((s, f) => s + size(join(p, f)), 0) : statSync(p).size);
console.log(`\n✓ ${OUT}\n  version ${version} — ${(size(OUT) / 1024 / 1024).toFixed(0)} MB`);
