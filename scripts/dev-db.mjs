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
    // ctype must understand Arabic letters, or the trigram search indexes ignore Arabic text.
    const client = pg.getPgClient();
    await client.connect();
    await client.query(`CREATE DATABASE ${db} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE '${process.platform === 'win32' ? 'en-US' : 'C.UTF-8'}'`).finally(() => client.end());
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
