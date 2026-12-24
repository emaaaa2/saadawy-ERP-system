import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

/** Loads the repo-root .env (if present) and validates configuration once at startup. */
function loadDotEnv() {
  const candidates = [resolve(process.cwd(), '.env'), resolve(process.cwd(), '../../.env')];
  const file = candidates.find((f) => existsSync(f));
  if (file) process.loadEnvFile(file);
}

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  /** 127.0.0.1 on the master host (only Caddy, on HTTPS, faces the network); 0.0.0.0 for development. */
  HOST: z.string().default('0.0.0.0'),
  /** Command-line tools (update, backup) start the app without its background jobs. */
  DISABLE_JOBS: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  TZ: z.string().default('Africa/Cairo'),
  APP_URL: z.string().url(),
  DATABASE_URL: z.string().startsWith('postgresql://'),
  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 characters'),
  SESSION_TTL_HOURS: z.coerce.number().positive().default(12),
  LOGIN_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  /** Signs this user in without the sign-in page, only in a browser on this same computer (localhost), and only
   *  while the account has no password (`npm run remove-password`). Unset = always show the sign-in page. */
  AUTO_LOGIN_USER: z.string().trim().toLowerCase().optional(),
  LOGIN_LOCK_MINUTES: z.coerce.number().int().positive().default(15),
  /** Max failed logins per IP within the lock window before the IP is throttled. */
  LOGIN_MAX_ATTEMPTS_PER_IP: z.coerce.number().int().positive().default(20),
  /** Product images and attachments. Default: <repo>/storage (outside git). */
  STORAGE_DIR: z.string().default(resolve(__dirname, '../../../../storage')),
  /** 'fake' = in-memory website for demos and training (refused in production). */
  WEBSITE_ADAPTER: z.enum(['supabase', 'fake']).default('supabase'),
  /** Website sync (phase 16): the website's Supabase project. Empty = sync not configured. Never logged or returned. */
  WEBSITE_SUPABASE_URL: z.string().url().optional().or(z.literal('').transform(() => undefined)),
  WEBSITE_SUPABASE_SERVICE_ROLE_KEY: z.string().optional().or(z.literal('').transform(() => undefined)),
  /** Backups (phase 17). Archives live here; the folder must be on the master host's own disk. */
  BACKUP_DIR: z.string().default(resolve(__dirname, '../../../../.local/backups')),
  /** Second copy on another device (NAS or a shared folder on another PC). Empty = no second copy. */
  BACKUP_SECONDARY_DIR: z.string().optional().or(z.literal('').transform(() => undefined)),
  /** Every archive is encrypted with a key derived from this passphrase. Empty = backups not set up. Never logged. */
  BACKUP_ENCRYPTION_KEY: z.string().min(16, 'BACKUP_ENCRYPTION_KEY must be at least 16 characters').optional().or(z.literal('').transform(() => undefined)),
  /** Optional S3-compatible cloud copy (Cloudflare R2, Backblaze B2, AWS S3, Supabase Storage S3…). */
  BACKUP_CLOUD_ENDPOINT: z.string().url().optional().or(z.literal('').transform(() => undefined)),
  BACKUP_CLOUD_BUCKET: z.string().optional().or(z.literal('').transform(() => undefined)),
  BACKUP_CLOUD_REGION: z.string().default('auto'),
  BACKUP_CLOUD_ACCESS_KEY: z.string().optional().or(z.literal('').transform(() => undefined)),
  BACKUP_CLOUD_SECRET_KEY: z.string().optional().or(z.literal('').transform(() => undefined)),
  /** Folder with pg_dump / pg_restore (PostgreSQL 17). Empty = look in the usual install folders. */
  PG_BIN_DIR: z.string().optional().or(z.literal('').transform(() => undefined)),
  /** Secure cookies need HTTPS; production runs behind Caddy with a local CA (D03). */
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
});

export type AppEnv = z.infer<typeof schema>;

let cached: AppEnv | undefined;

export function env(): AppEnv {
  if (cached) return cached;
  loadDotEnv();
  // Safety: automated tests can only ever touch the dedicated test database.
  if (process.env.NODE_ENV === 'test') {
    if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required when NODE_ENV=test');
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  }
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  if (parsed.data.NODE_ENV === 'production' && parsed.data.SESSION_SECRET.includes('dev-only')) {
    throw new Error('Refusing to start in production with the development SESSION_SECRET');
  }
  cached = parsed.data;
  return cached;
}

/** Tests switch databases between suites. */
export function resetEnvCache() {
  cached = undefined;
}

export function cookieSecure(): boolean {
  const e = env();
  return e.COOKIE_SECURE ?? e.NODE_ENV === 'production';
}
