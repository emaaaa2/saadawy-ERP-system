// Starts an isolated stack (throwaway database, API on 3300, web on 5300) and runs the Playwright suite against it.
//   npm run test:e2e            (add -- --headed to watch)
import { spawn, execSync } from 'node:child_process';
import { resolve } from 'node:path';
import { buildApi, dropDatabase, freshDatabase, ROOT, startApi, waitFor } from '../support/stack.mjs';

const DB = 'saadawy_test_e2e';
freshDatabase(DB);
const api = await startApi({ main: buildApi('e2e'), port: 3300, database: DB, name: 'e2e-api' });
// The production bundle, as the shop will get it (also far quicker to load than the dev server).
const webOut = resolve(ROOT, '.local/suite-web');
execSync(`"${process.execPath}" "${resolve(ROOT, 'node_modules/vite/bin/vite.js')}" build --outDir "${webOut}" --emptyOutDir`, { cwd: resolve(ROOT, 'apps/web'), stdio: 'pipe', timeout: 300_000 });
const web = spawn(process.execPath, [resolve(ROOT, 'node_modules/vite/bin/vite.js'), 'preview', '--outDir', webOut, '--port', '5300', '--strictPort'], {
  cwd: resolve(ROOT, 'apps/web'),
  env: { ...process.env, API_PROXY_TARGET: 'http://127.0.0.1:3300' },
  stdio: 'ignore',
  windowsHide: true,
});
let code = 1;
try {
  await waitFor('http://localhost:5300/', 60_000);
  code = await new Promise((r) => {
    const pw = spawn(process.execPath, [resolve(ROOT, 'node_modules/@playwright/test/cli.js'), 'test', '-c', 'tests/e2e/playwright.config.ts', ...process.argv.slice(2)], { cwd: ROOT, stdio: 'inherit' });
    pw.on('exit', r);
  });
} finally {
  if (process.platform === 'win32') execSync(`taskkill /PID ${web.pid} /T /F`, { stdio: 'ignore' });
  else web.kill();
  await api.kill();
  if (!process.argv.includes('--keep')) dropDatabase(DB);
}
process.exit(code);
