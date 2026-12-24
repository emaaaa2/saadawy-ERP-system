import { HttpStatus, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { AppError } from '../common/errors';
import { env } from '../config/env';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { NO_PASSWORD, burnPasswordCheck, hashPassword, passwordProblems, verifyPassword } from './password';
import { SessionService } from './session.service';

const invalidCredentials = () =>
  new AppError('INVALID_CREDENTIALS', 'اسم المستخدم أو كلمة المرور غير صحيحة', HttpStatus.UNAUTHORIZED);

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
  ) {}

  private async recordAttempt(username: string, userId: string | null, ip: string | undefined, success: boolean, reason?: string) {
    await this.prisma.loginAttempt.create({ data: { username, userId, ip: ip ?? null, success, reason: reason ?? null } });
  }

  /** Login with per-account lockout and per-IP throttling (R22: protection against repeated attempts). */
  async login(rawUsername: string, password: string, ip: string | undefined, userAgent: string | undefined) {
    const cfg = env();
    const security = await this.settings.get('system.security');
    const username = rawUsername.trim().toLowerCase();
    const windowStart = new Date(Date.now() - security.loginLockMinutes * 60_000);

    if (ip) {
      const ipFailures = await this.prisma.loginAttempt.count({
        where: { ip, success: false, createdAt: { gte: windowStart } },
      });
      if (ipFailures >= cfg.LOGIN_MAX_ATTEMPTS_PER_IP) {
        await this.recordAttempt(username, null, ip, false, 'IP_THROTTLED');
        throw new AppError('RATE_LIMITED', 'محاولات كثيرة من هذا الجهاز، حاول لاحقًا', HttpStatus.TOO_MANY_REQUESTS);
      }
    }

    const user = await this.prisma.user.findUnique({ where: { username } });
    if (!user) {
      await burnPasswordCheck(password);
      await this.recordAttempt(username, null, ip, false, 'UNKNOWN_USER');
      throw invalidCredentials();
    }

    if (user.lockedUntil && user.lockedUntil.getTime() > Date.now()) {
      await this.recordAttempt(username, user.id, ip, false, 'LOCKED');
      throw new AppError('ACCOUNT_LOCKED', 'الحساب مقفل مؤقتًا بسبب محاولات خاطئة متكررة', HttpStatus.TOO_MANY_REQUESTS, {
        lockedUntil: user.lockedUntil.toISOString(),
      });
    }

    const ok = await verifyPassword(user.passwordHash, password);
    if (!ok) {
      const failures = user.failedLoginCount + 1;
      const lock = failures >= security.loginMaxAttempts;
      await this.prisma.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: user.id },
          data: lock
            ? { failedLoginCount: 0, lockedUntil: new Date(Date.now() + security.loginLockMinutes * 60_000) }
            : { failedLoginCount: failures },
        });
        if (lock) {
          await this.audit.record(tx, { userId: null, ip }, {
            action: 'auth.account_locked',
            entityType: 'User',
            entityId: user.id,
            after: { username, minutes: security.loginLockMinutes },
          });
          await this.notifications.raiseSafe(tx, 'ACCOUNT_LOCKED', {
            key: user.id,
            titleAr: `الحساب "${user.displayName}" (${username}) اتقفل ${security.loginLockMinutes} دقيقة بعد ${security.loginMaxAttempts} محاولات دخول خاطئة${ip ? ` من ${ip}` : ''}`,
            titleEn: `Account "${user.displayName}" (${username}) locked for ${security.loginLockMinutes} min after ${security.loginMaxAttempts} wrong passwords${ip ? ` from ${ip}` : ''}`,
            link: '/users',
            data: { ip: ip ?? null },
            refType: 'User',
            refId: user.id,
          });
        }
      });
      await this.recordAttempt(username, user.id, ip, false, 'BAD_PASSWORD');
      throw invalidCredentials();
    }

    if (user.status !== 'ACTIVE') {
      await this.recordAttempt(username, user.id, ip, false, 'DISABLED');
      throw new AppError('ACCOUNT_DISABLED', 'هذا الحساب معطل، تواصل مع المدير', HttpStatus.FORBIDDEN);
    }

    const { token, session } = await this.sessions.create(user.id, ip, userAgent);
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() },
      });
      await this.audit.record(tx, { userId: user.id, employeeId: user.employeeId, ip }, {
        action: 'auth.login',
        entityType: 'UserSession',
        entityId: session.id,
        after: { userAgent: userAgent?.slice(0, 200) },
      });
    });
    await this.recordAttempt(username, user.id, ip, true);
    return token;
  }

  /** See AUTO_LOGIN_USER: null when it does not apply, so the sign-in page shows as usual. */
  async autoLogin(host: string | undefined, ip: string | undefined, userAgent: string | undefined): Promise<string | null> {
    const username = env().AUTO_LOGIN_USER;
    const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host ?? '');
    if (!username || !local) return null;
    const user = await this.prisma.user.findUnique({ where: { username }, select: { passwordHash: true, status: true } });
    if (!user || user.passwordHash !== NO_PASSWORD || user.status !== 'ACTIVE') return null;
    return this.login(username, '', ip, userAgent);
  }

  async changePassword(userId: string, sessionId: string, currentPassword: string, newPassword: string, ip?: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (!(await verifyPassword(user.passwordHash, currentPassword))) {
      throw new AppError('INVALID_CREDENTIALS', 'كلمة المرور الحالية غير صحيحة', HttpStatus.UNPROCESSABLE_ENTITY, {
        fields: { currentPassword: 'كلمة المرور الحالية غير صحيحة' },
      });
    }
    const problem = passwordProblems(newPassword, user.username);
    if (problem) {
      throw new AppError('VALIDATION_FAILED', problem, HttpStatus.UNPROCESSABLE_ENTITY, { fields: { newPassword: problem } });
    }
    if (await verifyPassword(user.passwordHash, newPassword)) {
      const msg = 'كلمة المرور الجديدة يجب أن تختلف عن الحالية';
      throw new AppError('VALIDATION_FAILED', msg, HttpStatus.UNPROCESSABLE_ENTITY, { fields: { newPassword: msg } });
    }
    const passwordHash = await hashPassword(newPassword);
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: userId }, data: { passwordHash, mustChangePassword: false } });
      // Other devices are signed out; this one stays.
      await tx.userSession.updateMany({
        where: { userId, revokedAt: null, id: { not: sessionId } },
        data: { revokedAt: new Date(), revokedById: userId },
      });
      await this.audit.record(tx, { userId, employeeId: user.employeeId, ip }, {
        action: 'auth.password_changed',
        entityType: 'User',
        entityId: userId,
      });
    });
  }
}
