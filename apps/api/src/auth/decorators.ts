import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import type { PermissionKey } from '@saadawy/shared';
import type { AppRequest, AuthUser } from './auth.types';

export const IS_PUBLIC = 'auth:public';
export const PERMISSIONS_KEY = 'auth:permissions';
export const ALLOW_PASSWORD_CHANGE = 'auth:allowWhilePasswordChange';

/** No session required (login, first-run setup, health). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/** Every listed permission is required. Enforced server-side by AuthGuard. */
export const RequirePermission = (...keys: PermissionKey[]) => SetMetadata(PERMISSIONS_KEY, keys);

/** Reachable even when the user must change their password first. */
export const AllowWhilePasswordChange = () => SetMetadata(ALLOW_PASSWORD_CHANGE, true);

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser => {
  const req = ctx.switchToHttp().getRequest<AppRequest>();
  return req.user!;
});

/** Audit context for the current request. */
export function auditCtx(req: AppRequest) {
  return {
    userId: req.user?.id ?? null,
    employeeId: req.user?.employeeId ?? null,
    ip: req.ip ?? null,
  };
}
