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
  TZ: z.string().default('Africa/Cairo'),
  APP_URL: z.string().url(),
  DATABASE_URL: z.string().startsWith('postgresql://'),
  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 characters'),
  SESSION_TTL_HOURS: z.coerce.number().positive().default(12),
  LOGIN_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  LOGIN_LOCK_MINUTES: z.coerce.number().int().positive().default(15),
  /** Max failed logins per IP within the lock window before the IP is throttled. */
  LOGIN_MAX_ATTEMPTS_PER_IP: z.coerce.number().int().positive().default(20),
  /** Product images and attachments. Default: <repo>/storage (outside git). */
  STORAGE_DIR: z.string().default(resolve(__dirname, '../../../../storage')),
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
