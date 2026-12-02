import { HttpStatus } from '@nestjs/common';
import { z } from 'zod';
import { AppError } from './errors';

/** Validates untrusted input with Zod; failures become 422 VALIDATION_FAILED with per-field messages. */
export function parse<T extends z.ZodTypeAny>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    const fields: Record<string, string> = {};
    for (const issue of result.error.issues) {
      const key = issue.path.join('.') || '_';
      fields[key] ??= issue.message;
    }
    throw new AppError('VALIDATION_FAILED', 'البيانات المدخلة غير صحيحة', HttpStatus.UNPROCESSABLE_ENTITY, { fields });
  }
  return result.data;
}

export const uuid = z.string().uuid();

export const pagination = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

export const notFound = (what = 'العنصر') => new AppError('NOT_FOUND', `${what} غير موجود`, HttpStatus.NOT_FOUND);
export const forbidden = (message = 'ليس لديك صلاحية لتنفيذ هذه العملية') =>
  new AppError('FORBIDDEN', message, HttpStatus.FORBIDDEN);
export const conflict = (code: string, message: string, details?: Record<string, unknown>) =>
  new AppError(code, message, HttpStatus.CONFLICT, details);
