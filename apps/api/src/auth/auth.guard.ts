import { CanActivate, ExecutionContext, HttpStatus, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { PermissionKey } from '@saadawy/shared';
import { AppError } from '../common/errors';
import { maintenance } from '../common/system';
import { ALLOW_PASSWORD_CHANGE, IS_PUBLIC, PERMISSIONS_KEY } from './decorators';
import { AppRequest, CSRF_HEADER, SESSION_COOKIE } from './auth.types';
import { SessionService } from './session.service';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Global guard: every route is private unless marked @Public().
 * Order: session → CSRF (unsafe methods) → forced password change → permissions.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (maintenance.active) {
      const path = context.switchToHttp().getRequest<AppRequest>().path ?? '';
      if (!/\/(system\/health|backups\/status)$/.test(path)) {
        throw new AppError('MAINTENANCE', 'النظام بيسترجع نسخة احتياطية دلوقتي — حاول بعد دقايق', HttpStatus.SERVICE_UNAVAILABLE);
      }
    }
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const req = context.switchToHttp().getRequest<AppRequest>();
    const token: string | undefined = req.cookies?.[SESSION_COOKIE];
    const user = token ? await this.sessions.resolve(token) : null;
    if (!token || !user) {
      throw new AppError('UNAUTHENTICATED', 'يجب تسجيل الدخول', HttpStatus.UNAUTHORIZED);
    }

    if (!SAFE_METHODS.has(req.method) && !this.sessions.csrfMatches(token, req.header(CSRF_HEADER))) {
      throw new AppError('CSRF_INVALID', 'انتهت صلاحية الصفحة، أعد تحميلها', HttpStatus.FORBIDDEN);
    }

    req.user = user;
    req.sessionToken = token;

    if (user.mustChangePassword && !this.reflector.getAllAndOverride<boolean>(ALLOW_PASSWORD_CHANGE, targets)) {
      throw new AppError('PASSWORD_CHANGE_REQUIRED', 'يجب تغيير كلمة المرور أولًا', HttpStatus.FORBIDDEN);
    }

    const required = this.reflector.getAllAndOverride<PermissionKey[]>(PERMISSIONS_KEY, targets) ?? [];
    const missing = required.filter((p) => !user.permissions.has(p));
    if (missing.length > 0) {
      throw new AppError('FORBIDDEN', 'ليس لديك صلاحية لتنفيذ هذه العملية', HttpStatus.FORBIDDEN, { missing });
    }
    return true;
  }
}

/** Branch scoping helper (R22): use in services for any branch-bound read or write. */
export function assertBranchAccess(user: { isSuperAdmin: boolean; branches: { id: string }[] }, branchId: string) {
  if (user.isSuperAdmin) return;
  if (!user.branches.some((b) => b.id === branchId)) {
    throw new AppError('BRANCH_FORBIDDEN', 'ليس لديك صلاحية على هذا الفرع', HttpStatus.FORBIDDEN);
  }
}
