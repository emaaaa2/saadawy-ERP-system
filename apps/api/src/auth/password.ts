import { hash, verify } from '@node-rs/argon2';
import { z } from 'zod';

// Argon2id with OWASP-recommended parameters (19 MiB, t=2, p=1). Value 2 = Algorithm.Argon2id
// (the package exports it as a const enum, which isolated-module compilers cannot inline).
const OPTIONS = { algorithm: 2, memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;

export function hashPassword(password: string): Promise<string> {
  return hash(password, OPTIONS);
}

/** Stored instead of a hash when the owner removed this account's password (`npm run remove-password`). */
export const NO_PASSWORD = 'NO_PASSWORD';

export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  if (passwordHash === NO_PASSWORD) return true;
  try {
    return await verify(passwordHash, password);
  } catch {
    return false;
  }
}

// Used when the username does not exist, so response time does not reveal valid usernames.
let dummyHash: Promise<string> | undefined;
export async function burnPasswordCheck(password: string) {
  dummyHash ??= hashPassword('dummy-password-for-timing');
  await verifyPassword(await dummyHash, password);
}

export const usernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, 'اسم المستخدم 3 أحرف على الأقل')
  .max(50)
  .regex(/^[a-z0-9._-]+$/, 'اسم المستخدم: حروف إنجليزية صغيرة وأرقام و . _ - فقط');

// Easy passwords are the owner's choice; what stops guessing is the lock after LOGIN_MAX_ATTEMPTS wrong tries.
export const passwordSchema = z
  .string()
  .min(4, 'كلمة المرور 4 حروف أو أرقام على الأقل')
  .max(128, 'كلمة المرور طويلة جدًا');

export function passwordProblems(password: string, username: string): string | null {
  if (password.trim().toLowerCase() === username.toLowerCase()) return 'كلمة المرور ماينفعش تكون نفس اسم المستخدم';
  return null;
}
