import type { Request } from 'express';
import type { PermissionKey } from '@saadawy/shared';

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  locale: string;
  employeeId: string | null;
  sessionId: string;
  mustChangePassword: boolean;
  isSuperAdmin: boolean;
  roles: { id: string; key: string; nameAr: string; nameEn: string; maxDiscountPercent: string | null }[];
  permissions: Set<PermissionKey>;
  branches: { id: string; code: string; nameAr: string; nameEn: string | null }[];
}

export interface AppRequest extends Request {
  requestId?: string;
  user?: AuthUser;
  sessionToken?: string;
}

export const SESSION_COOKIE = 'sid';
export const CSRF_COOKIE = 'csrf';
export const CSRF_HEADER = 'x-csrf-token';
