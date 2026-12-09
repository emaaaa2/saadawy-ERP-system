import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ALL_PERMISSIONS, type PermissionKey } from '@saadawy/shared';
import { z } from 'zod';
import { AuditContext, AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { hashPassword, passwordProblems, passwordSchema, usernameSchema } from '../auth/password';
import { AppError } from '../common/errors';
import { conflict, forbidden, notFound } from '../common/validation';
import { PrismaService } from '../prisma/prisma.service';

const permissionKey = z.enum(ALL_PERMISSIONS as [PermissionKey, ...PermissionKey[]]);

export const createUserSchema = z.object({
  username: usernameSchema,
  displayName: z.string().trim().min(2, 'أدخل الاسم').max(100),
  password: passwordSchema,
  roleIds: z.array(z.string().uuid()).min(1, 'اختر دورًا واحدًا على الأقل'),
  branchIds: z.array(z.string().uuid()).default([]),
  locale: z.enum(['ar', 'en']).default('ar'),
  /** The employee this login belongs to (sales commission, payslip, audit). */
  employeeId: z.string().uuid().nullable().optional(),
});

export const updateUserSchema = z.object({
  displayName: z.string().trim().min(2).max(100).optional(),
  roleIds: z.array(z.string().uuid()).min(1, 'اختر دورًا واحدًا على الأقل').optional(),
  branchIds: z.array(z.string().uuid()).optional(),
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
  locale: z.enum(['ar', 'en']).optional(),
  permissionOverrides: z.array(z.object({ key: permissionKey, granted: z.boolean() })).optional(),
  employeeId: z.string().uuid().nullable().optional(),
});

export const resetPasswordSchema = z.object({ newPassword: passwordSchema });

const userInclude = {
  roles: { include: { role: { select: { id: true, key: true, nameAr: true, nameEn: true } } } },
  branches: { include: { branch: { select: { id: true, code: true, nameAr: true } } } },
  permissionOverrides: true,
  employee: { select: { id: true, code: true, name: true, status: true } },
  _count: { select: { sessions: { where: { revokedAt: null, expiresAt: { gt: new Date(0) } } } } },
} satisfies Prisma.UserInclude;

type UserRow = Prisma.UserGetPayload<{ include: typeof userInclude }>;

function present(u: UserRow) {
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    locale: u.locale,
    status: u.status,
    mustChangePassword: u.mustChangePassword,
    lockedUntil: u.lockedUntil && u.lockedUntil > new Date() ? u.lockedUntil : null,
    lastLoginAt: u.lastLoginAt,
    createdAt: u.createdAt,
    roles: u.roles.map((r) => r.role),
    branches: u.branches.map((b) => b.branch),
    permissionOverrides: u.permissionOverrides.map((o) => ({ key: o.permissionKey, granted: o.granted })),
    employee: u.employee,
  };
}

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async list(q?: string) {
    const where: Prisma.UserWhereInput = q
      ? { OR: [{ username: { contains: q, mode: 'insensitive' } }, { displayName: { contains: q, mode: 'insensitive' } }] }
      : {};
    const users = await this.prisma.user.findMany({ where, include: userInclude, orderBy: { createdAt: 'asc' } });
    return users.map(present);
  }

  async get(id: string) {
    const u = await this.prisma.user.findUnique({ where: { id }, include: userInclude });
    if (!u) throw notFound('المستخدم');
    return present(u);
  }

  /**
   * Prevents privilege escalation: a non-super-admin can only hand out permissions they hold,
   * and only a super admin can create or edit super admins.
   */
  private async assertCanAssign(actor: AuthUser, roleIds: string[], grants: PermissionKey[]) {
    const roles = await this.prisma.role.findMany({ where: { id: { in: roleIds } }, include: { permissions: true } });
    if (roles.length !== new Set(roleIds).size) {
      throw new AppError('VALIDATION_FAILED', 'دور غير موجود', HttpStatus.UNPROCESSABLE_ENTITY, { fields: { roleIds: 'دور غير موجود' } });
    }
    if (actor.isSuperAdmin) return roles;
    if (roles.some((r) => r.key === 'SUPER_ADMIN')) throw forbidden('فقط مدير النظام يمكنه منح دور مدير النظام');
    const wanted = new Set<string>([...roles.flatMap((r) => r.permissions.map((p) => p.permissionKey)), ...grants]);
    const missing = [...wanted].filter((p) => !actor.permissions.has(p as PermissionKey));
    if (missing.length) {
      throw new AppError('FORBIDDEN', 'لا يمكنك منح صلاحيات لا تملكها', HttpStatus.FORBIDDEN, { missing });
    }
    return roles;
  }

  private async assertBranches(branchIds: string[]) {
    const n = await this.prisma.branch.count({ where: { id: { in: branchIds } } });
    if (n !== new Set(branchIds).size) {
      throw new AppError('VALIDATION_FAILED', 'فرع غير موجود', HttpStatus.UNPROCESSABLE_ENTITY, { fields: { branchIds: 'فرع غير موجود' } });
    }
  }

  /** A login can belong to one current employee, and an employee to one login. */
  private async assertEmployee(employeeId: string | null | undefined, userId?: string) {
    if (!employeeId) return;
    const e = await this.prisma.employee.findUnique({ where: { id: employeeId }, include: { user: { select: { id: true, username: true } } } });
    if (!e || e.status === 'TERMINATED') {
      throw new AppError('VALIDATION_FAILED', 'الموظف غير موجود أو انتهت خدمته', HttpStatus.UNPROCESSABLE_ENTITY, { fields: { employeeId: 'الموظف غير موجود أو انتهت خدمته' } });
    }
    if (e.user && e.user.id !== userId) {
      throw conflict('EMPLOYEE_LINKED', `الموظف مربوط بالفعل بالمستخدم ${e.user.username}`, { fields: { employeeId: `مربوط بالمستخدم ${e.user.username}` } });
    }
  }

  /** Employees to link to a login (for whoever manages users; no salary data). */
  async employeeOptions() {
    const rows = await this.prisma.employee.findMany({
      where: { status: { not: 'TERMINATED' } },
      orderBy: { code: 'asc' },
      select: { id: true, code: true, name: true, jobTitle: true, branch: { select: { nameAr: true } }, user: { select: { id: true, username: true } } },
    });
    return rows.map((e) => ({ id: e.id, code: e.code, name: e.name, jobTitle: e.jobTitle, branch: e.branch.nameAr, linkedUser: e.user }));
  }

  private async isSuperAdmin(userId: string) {
    return (await this.prisma.userRole.count({ where: { userId, role: { key: 'SUPER_ADMIN' } } })) > 0;
  }

  async create(actor: AuthUser, ctx: AuditContext, input: z.infer<typeof createUserSchema>) {
    const problem = passwordProblems(input.password, input.username);
    if (problem) throw new AppError('VALIDATION_FAILED', problem, HttpStatus.UNPROCESSABLE_ENTITY, { fields: { password: problem } });
    await this.assertCanAssign(actor, input.roleIds, []);
    await this.assertBranches(input.branchIds);
    await this.assertEmployee(input.employeeId);
    if (await this.prisma.user.findUnique({ where: { username: input.username } })) {
      throw conflict('USERNAME_TAKEN', 'اسم المستخدم مستخدم بالفعل', { fields: { username: 'اسم المستخدم مستخدم بالفعل' } });
    }
    const passwordHash = await hashPassword(input.password);
    const id = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          username: input.username,
          displayName: input.displayName,
          locale: input.locale,
          employeeId: input.employeeId ?? null,
          passwordHash,
          mustChangePassword: true,
          roles: { create: input.roleIds.map((roleId) => ({ roleId })) },
          branches: { create: input.branchIds.map((branchId) => ({ branchId })) },
        },
      });
      await this.audit.record(tx, ctx, {
        action: 'user.create',
        entityType: 'User',
        entityId: user.id,
        after: { username: input.username, displayName: input.displayName, roleIds: input.roleIds, branchIds: input.branchIds, employeeId: input.employeeId ?? null },
      });
      return user.id;
    });
    return this.get(id);
  }

  async update(actor: AuthUser, ctx: AuditContext, id: string, input: z.infer<typeof updateUserSchema>) {
    const before = await this.get(id);
    const self = actor.id === id;
    const targetIsSuper = await this.isSuperAdmin(id);
    if (targetIsSuper && !actor.isSuperAdmin) throw forbidden('فقط مدير النظام يمكنه تعديل مدير النظام');
    if (self && input.status === 'INACTIVE') throw forbidden('لا يمكنك تعطيل حسابك');
    if (self && (input.roleIds || input.permissionOverrides)) throw forbidden('لا يمكنك تعديل صلاحياتك بنفسك');

    const roleIds = input.roleIds ?? before.roles.map((r) => r.id);
    const grants = (input.permissionOverrides ?? []).filter((o) => o.granted).map((o) => o.key);
    const roles = await this.assertCanAssign(actor, roleIds, grants);
    if (input.branchIds) await this.assertBranches(input.branchIds);
    await this.assertEmployee(input.employeeId, id);

    // Never leave the system without an active super admin.
    const losesSuper = targetIsSuper && (input.status === 'INACTIVE' || !roles.some((r) => r.key === 'SUPER_ADMIN'));
    if (losesSuper) {
      const others = await this.prisma.user.count({
        where: { id: { not: id }, status: 'ACTIVE', roles: { some: { role: { key: 'SUPER_ADMIN' } } } },
      });
      if (others === 0) throw conflict('LAST_SUPER_ADMIN', 'لا يمكن إزالة آخر مدير نظام نشط');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id },
        data: { displayName: input.displayName, status: input.status, locale: input.locale, ...(input.employeeId !== undefined ? { employeeId: input.employeeId } : {}) },
      });
      if (input.roleIds) {
        await tx.userRole.deleteMany({ where: { userId: id } });
        await tx.userRole.createMany({ data: input.roleIds.map((roleId) => ({ userId: id, roleId })) });
      }
      if (input.branchIds) {
        await tx.userBranch.deleteMany({ where: { userId: id } });
        await tx.userBranch.createMany({ data: input.branchIds.map((branchId) => ({ userId: id, branchId })) });
      }
      if (input.permissionOverrides) {
        await tx.userPermission.deleteMany({ where: { userId: id } });
        await tx.userPermission.createMany({
          data: input.permissionOverrides.map((o) => ({ userId: id, permissionKey: o.key, granted: o.granted })),
        });
      }
      if (input.status === 'INACTIVE') {
        await tx.userSession.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date(), revokedById: actor.id } });
      }
      await this.audit.record(tx, ctx, { action: 'user.update', entityType: 'User', entityId: id, before, after: input });
    });
    return this.get(id);
  }

  async resetPassword(actor: AuthUser, ctx: AuditContext, id: string, newPassword: string) {
    const target = await this.prisma.user.findUnique({ where: { id } });
    if (!target) throw notFound('المستخدم');
    if ((await this.isSuperAdmin(id)) && !actor.isSuperAdmin) throw forbidden('فقط مدير النظام يمكنه تعديل مدير النظام');
    const problem = passwordProblems(newPassword, target.username);
    if (problem) throw new AppError('VALIDATION_FAILED', problem, HttpStatus.UNPROCESSABLE_ENTITY, { fields: { newPassword: problem } });
    const passwordHash = await hashPassword(newPassword);
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id },
        data: { passwordHash, mustChangePassword: true, failedLoginCount: 0, lockedUntil: null },
      });
      await tx.userSession.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date(), revokedById: actor.id } });
      await this.audit.record(tx, ctx, { action: 'user.reset_password', entityType: 'User', entityId: id });
    });
    return { ok: true };
  }

  async unlock(ctx: AuditContext, id: string) {
    await this.get(id);
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id }, data: { failedLoginCount: 0, lockedUntil: null } });
      await this.audit.record(tx, ctx, { action: 'user.unlock', entityType: 'User', entityId: id });
    });
    return this.get(id);
  }

  sessions(userId: string) {
    return this.prisma.userSession.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { lastSeenAt: 'desc' },
      select: { id: true, ip: true, userAgent: true, createdAt: true, lastSeenAt: true, expiresAt: true },
    });
  }

  async revokeSession(actor: AuthUser, ctx: AuditContext, sessionId: string) {
    const s = await this.prisma.userSession.findUnique({ where: { id: sessionId } });
    if (!s) throw notFound('الجلسة');
    if (s.userId !== actor.id && !actor.permissions.has('users.manage')) throw forbidden();
    await this.prisma.$transaction(async (tx) => {
      await tx.userSession.updateMany({ where: { id: sessionId, revokedAt: null }, data: { revokedAt: new Date(), revokedById: actor.id } });
      await this.audit.record(tx, ctx, { action: 'session.revoke', entityType: 'UserSession', entityId: sessionId, after: { userId: s.userId } });
    });
    return { ok: true };
  }

  loginAttempts(userId: string) {
    return this.prisma.loginAttempt.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 50 });
  }
}
