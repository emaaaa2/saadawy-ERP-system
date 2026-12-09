/**
 * PostgreSQL client tools (pg_dump / pg_restore) for backups. On the master host they come with the PostgreSQL 17
 * install; in development they can be unpacked under .local/pgbin. The password goes through PGPASSWORD (never on the
 * command line, never logged).
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { env } from '../config/env';

export type PgTool = 'pg_dump' | 'pg_restore';

const exe = (t: string) => (process.platform === 'win32' ? `${t}.exe` : t);

function candidates(): string[] {
  const list: string[] = [];
  if (env().PG_BIN_DIR) list.push(env().PG_BIN_DIR!);
  if (process.platform === 'win32') {
    for (const v of ['17', '18']) list.push(`C:\\Program Files\\PostgreSQL\\${v}\\bin`);
  } else {
    list.push('/usr/lib/postgresql/17/bin', '/usr/local/bin', '/usr/bin');
  }
  list.push(resolve(__dirname, '../../../../.local/pgbin/pgsql/bin'));
  return list;
}

/** Full path of a tool, or null when PostgreSQL client tools are not installed where we look. */
export function findTool(tool: PgTool): string | null {
  for (const dir of candidates()) {
    const p = join(dir, exe(tool));
    if (existsSync(p)) return p;
  }
  return null;
}

export interface Conn {
  host: string;
  port: string;
  user: string;
  password: string;
  database: string;
}

export function parseDbUrl(url: string): Conn {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: u.port || '5432',
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: decodeURIComponent(u.pathname.replace(/^\//, '')),
  };
}

/** Same server and credentials, another database (the scratch database of a restore test). */
export function withDatabase(url: string, database: string) {
  const u = new URL(url);
  u.pathname = `/${encodeURIComponent(database)}`;
  return u.toString();
}

export function connArgs(c: Conn) {
  return ['-h', c.host, '-p', c.port, '-U', c.user, '-d', c.database, '--no-password'];
}

/** Runs a tool to completion; rejects with the tail of its stderr (which never contains the password). */
export function runTool(tool: PgTool, conn: Conn, args: string[], extraEnv: Record<string, string> = {}): Promise<void> {
  const bin = findTool(tool);
  if (!bin) return Promise.reject(new Error(`${tool} غير موجود — ثبّت أدوات PostgreSQL 17 أو حدد مكانها في PG_BIN_DIR`));
  return new Promise((res, rej) => {
    const child = spawn(bin, [...connArgs(conn), ...args], {
      env: { ...process.env, PGPASSWORD: conn.password, PGCONNECT_TIMEOUT: '15', ...extraEnv },
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let err = '';
    child.stderr.on('data', (d: Buffer) => {
      err = (err + d.toString('utf8')).slice(-2000);
    });
    child.on('error', rej);
    child.on('close', (code) => (code === 0 ? res() : rej(new Error(`${tool} فشل (${code}): ${err.trim().split('\n').slice(-3).join(' | ')}`))));
  });
}
