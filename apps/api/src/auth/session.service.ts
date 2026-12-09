import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { Response } from 'express';
import { ALL_PERMISSIONS, type PermissionKey } from '@saadawy/shared';
import { cookieSecure, env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { AuthUser, CSRF_COOKIE, SESSION_COOKIE } from './auth.types';

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
const TOUCH_EVERY_MS = 60_000;

/**
 * Server-side sessions (D06): the cookie holds a random token, the database only its SHA-256.
 * Revoking a row logs the device out on its very next request.
 */
@Injectable()
export class SessionService {
  /** Last known session length (System settings); refreshed whenever a session is created or extended. */
  private ttl = env().SESSION_TTL_HOURS * 3_600_000;

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  private ttlMs() {
    return this.ttl;
  }

  private async refreshTtl() {
    this.ttl = (await this.settings.get('system.security')).sessionTtlHours * 3_600_000;
    return this.ttl;
  }

  /** Signed double-submit CSRF token bound to the session token. */
  csrfFor(token: string): string {
    return createHmac('sha256', env().SESSION_SECRET).update(`csrf:${token}`).digest('base64url');
  }

  csrfMatches(token: string, provided: string | undefined): boolean {
    if (!provided) return false;
    const expected = Buffer.from(this.csrfFor(token));
    const given = Buffer.from(provided);
    return expected.length === given.length && timingSafeEqual(expected, given);
  }

  async create(userId: string, ip: string | undefined, userAgent: string | undefined) {
    const token = randomBytes(32).toString('base64url');
    await this.refreshTtl();
    const session = await this.prisma.userSession.create({
      data: {
        userId,
        tokenHash: sha256(token),
        ip: ip ?? null,
        userAgent: userAgent?.slice(0, 300) ?? null,
        expiresAt: new Date(Date.now() + this.ttlMs()),
      },
    });
    return { token, session };
  }

  setCookies(res: Response, token: string) {
    const common = { secure: cookieSecure(), sameSite: 'strict' as const, path: '/', maxAge: this.ttlMs() };
    res.cookie(SESSION_COOKIE, token, { ...common, httpOnly: true });
    res.cookie(CSRF_COOKIE, this.csrfFor(token), { ...common, httpOnly: false });
  }

  clearCookies(res: Response) {
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    res.clearCookie(CSRF_COOKIE, { path: '/' });
  }

  /** Resolves a cookie token to the full authorisation context, or null when invalid/expired/revoked. */
  async resolve(token: string): Promise<AuthUser | null> {
    const session = await this.prisma.userSession.findUnique({ where: { tokenHash: sha256(token) } });
    const now = Date.now();
    if (!session || session.revokedAt || session.expiresAt.getTime() <= now) return null;

    const user = await this.prisma.user.findUnique({
      where: { id: session.userId },
      include: {
        roles: { include: { role: { include: { permissions: true } } } },
        permissionOverrides: true,
        branches: { include: { branch: true } },
      },
    });
    if (!user || user.status !== 'ACTIVE') return null;

    // Sliding idle timeout, written at most once a minute.
    if (now - session.lastSeenAt.getTime() > TOUCH_EVERY_MS) {
      await this.refreshTtl();
      await this.prisma.userSession.update({
        where: { id: session.id },
        data: { lastSeenAt: new Date(now), expiresAt: new Date(now + this.ttlMs()) },
      });
    }

    const isSuperAdmin = user.roles.some((r) => r.role.key === 'SUPER_ADMIN');
    const permissions = new Set<PermissionKey>();
    if (isSuperAdmin) ALL_PERMISSIONS.forEach((p) => permissions.add(p));
    for (const ur of user.roles) for (const rp of ur.role.permissions) permissions.add(rp.permissionKey as PermissionKey);
    for (const o of user.permissionOverrides) {
      if (o.granted) permissions.add(o.permissionKey as PermissionKey);
      else if (!isSuperAdmin) permissions.delete(o.permissionKey as PermissionKey);
    }

    let branches = user.branches.map((b) => b.branch);
    if (isSuperAdmin) branches = await this.prisma.branch.findMany({ where: { status: 'ACTIVE' } });

    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      locale: user.locale,
      employeeId: user.employeeId,
      sessionId: session.id,
      mustChangePassword: user.mustChangePassword,
      isSuperAdmin,
      roles: user.roles.map((r) => ({
        id: r.role.id,
        key: r.role.key,
        nameAr: r.role.nameAr,
        nameEn: r.role.nameEn,
        maxDiscountPercent: r.role.maxDiscountPercent?.toString() ?? null,
      })),
      permissions,
      branches: branches
        .filter((b) => b.status === 'ACTIVE')
        .map((b) => ({ id: b.id, code: b.code, nameAr: b.nameAr, nameEn: b.nameEn })),
    };
  }

  revoke(sessionId: string, byUserId: string | null) {
    return this.prisma.userSession.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date(), revokedById: byUserId },
    });
  }

  revokeAllForUser(userId: string, byUserId: string | null, exceptSessionId?: string) {
    return this.prisma.userSession.updateMany({
      where: { userId, revokedAt: null, ...(exceptSessionId ? { id: { not: exceptSessionId } } : {}) },
      data: { revokedAt: new Date(), revokedById: byUserId },
    });
  }
}

/** Serialisable "me" payload for the frontend. */
export function toMe(user: AuthUser, csrfToken: string) {
  return {
    user: {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      locale: user.locale,
      mustChangePassword: user.mustChangePassword,
    },
    isSuperAdmin: user.isSuperAdmin,
    roles: user.roles,
    permissions: [...user.permissions].sort(),
    branches: user.branches,
    csrfToken,
  };
}
