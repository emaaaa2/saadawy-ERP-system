// Development-only PostgreSQL 17 without a system install (uses the embedded-postgres npm binaries).
// Production uses a real PostgreSQL Windows service — see DEPLOYMENT.md.
// Usage: npm run db:start   (Ctrl+C to stop)
import EmbeddedPostgres from 'embedded-postgres';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const port = Number(process.env.DEV_DB_PORT ?? 5433);
const databaseDir = resolve(process.env.DEV_DB_DIR ?? '.local/pgdata');
const pg = new EmbeddedPostgres({
  databaseDir,
  user: 'postgres',
  password: 'postgres',
  port,
  persistent: true,
  initdbFlags: ['--encoding=UTF8', '--locale=C'],
});

const fresh = !existsSync(databaseDir);
if (fresh) await pg.initialise();
await pg.start();
for (const db of ['saadawy_erp', 'saadawy_test']) {
  try {
    await pg.createDatabase(db);
    console.log(`created database ${db}`);
  } catch {
    /* already exists */
  }
}
console.log(`PostgreSQL ready on localhost:${port} (data: ${databaseDir})`);

const stop = async () => {
  await pg.stop();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
setInterval(() => {}, 1 << 30);
