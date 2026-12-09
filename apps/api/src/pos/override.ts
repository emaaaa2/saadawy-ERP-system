import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Body, Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AppRequest } from '../auth/auth.types';
import { auditCtx } from '../auth/decorators';
import { burnPasswordCheck, verifyPassword } from '../auth/password';
import { AppError } from '../common/errors';
import { parse } from '../common/validation';
import { env } from '../config/env';
import { cairoDate } from '../finance/ledger';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';

const TTL_MS = 2 * 60_000;
const ALLOWED = ['sales.discount.override', 'sales.invoice.cancel', 'sales.return.create'] as const;
type OverridePermission = (typeof ALLOWED)[number];

const sign = (payload: string) => createHmac('sha256', env().SESSION_SECRET).update(`override:${payload}`).digest('base64url');

/** Verifies a supervisor approval token; returns the approver's user id. */
export function verifyOverride(token: string | null | undefined, permission: OverridePermission): string | null {
  if (!token) return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { uid: string; perm: string; exp: number };
    if (data.perm !== permission || data.exp < Date.now()) return null;
    return data.uid;
  } catch {
    return null;
  }
}

/**
 * Supervisor approval at the till (R10: "منع تجاوز الحد الأقصى للخصم دون موافقة مستخدم مخول").
 * The supervisor types their own username and password on the cashier's screen; the cashier's session is unchanged.
 * The resulting token is valid for 2 minutes and only for the requested permission.
 */
@Controller('auth')
export class OverrideController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  @Post('approve-override')
  @HttpCode(200)
  async approve(@Body() body: unknown, @Req() req: AppRequest) {
    const input = parse(z.object({ username: z.string().trim().toLowerCase().min(1), password: z.string().min(1), permission: z.enum(ALLOWED) }), body);
    const deny = () => new AppError('APPROVAL_DENIED', 'بيانات المشرف غير صحيحة أو ليس له هذه الصلاحية', HttpStatus.FORBIDDEN);
    const user = await this.prisma.user.findUnique({
      where: { username: input.username },
      include: { roles: { include: { role: { include: { permissions: true } } } }, permissionOverrides: true },
    });
    if (!user) {
      await burnPasswordCheck(input.password);
      throw deny();
    }
    if (user.status !== 'ACTIVE' || (user.lockedUntil && user.lockedUntil > new Date())) throw deny();
    const ok = await verifyPassword(user.passwordHash, input.password);
    await this.prisma.loginAttempt.create({ data: { username: input.username, userId: user.id, ip: req.ip ?? null, success: ok, reason: `OVERRIDE:${input.permission}` } });
    if (!ok) throw deny();
    const isSuper = user.roles.some((r) => r.role.key === 'SUPER_ADMIN');
    const denied = user.permissionOverrides.some((o) => o.permissionKey === input.permission && !o.granted);
    const has =
      isSuper ||
      (!denied &&
        (user.roles.some((r) => r.role.permissions.some((p) => p.permissionKey === input.permission)) ||
          user.permissionOverrides.some((o) => o.permissionKey === input.permission && o.granted)));
    if (!has) throw deny();
    const payload = Buffer.from(JSON.stringify({ uid: user.id, perm: input.permission, exp: Date.now() + TTL_MS, n: randomBytes(6).toString('hex') })).toString('base64url');
    if (input.permission === 'sales.discount.override') {
      // One alert per supervisor per day; each approval bumps its count.
      const day = cairoDate().toISOString().slice(0, 10);
      const by = req.user?.displayName ?? '';
      await this.prisma.$transaction((tx) =>
        this.notifications.raiseSafe(tx, 'DISCOUNT_OVERRIDE', {
          key: `${user.id}:${day}`,
          titleAr: `${user.displayName} وافق على خصم أكبر من المسموح${by ? ` للكاشير ${by}` : ''} (${day})`,
          titleEn: `${user.displayName} approved a discount above the limit${by ? ` for ${by}` : ''} (${day})`,
          link: `/audit`,
          data: { day, lastRequestedBy: req.user?.id ?? null },
          refType: 'User',
          refId: user.id,
        }),
      );
    }
    await this.audit.recordStandalone(auditCtx(req), { action: 'auth.override_approved', entityType: 'User', entityId: user.id, after: { permission: input.permission, requestedBy: req.user?.id } });
    return { token: `${payload}.${sign(payload)}`, approver: { id: user.id, displayName: user.displayName }, expiresInSeconds: TTL_MS / 1000 };
  }
}
