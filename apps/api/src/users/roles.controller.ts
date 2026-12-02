import { randomBytes } from 'node:crypto';
import { Body, Controller, Delete, Get, HttpStatus, Param, Patch, Post, Req } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ALL_PERMISSIONS, PERMISSIONS, type PermissionKey } from '@saadawy/shared';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AppRequest, AuthUser } from '../auth/auth.types';
import { auditCtx, CurrentUser, RequirePermission } from '../auth/decorators';
import { AppError } from '../common/errors';
import { conflict, forbidden, notFound, parse, uuid } from '../common/validation';
import { PrismaService } from '../prisma/prisma.service';

const permissionKey = z.enum(ALL_PERMISSIONS as [PermissionKey, ...PermissionKey[]]);
const roleSchema = z.object({
  nameAr: z.string().trim().min(2, 'أدخل اسم الدور').max(60),
  nameEn: z.string().trim().min(2, 'Enter the role name').max(60),
  permissions: z.array(permissionKey),
  maxDiscountPercent: z
    .string()
    .regex(/^\d{1,3}(\.\d{1,2})?$/, 'نسبة غير صحيحة')
    .refine((v) => Number(v) <= 100, 'الحد الأقصى 100%')
    .nullable()
    .optional(),
});

@Controller()
export class RolesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Get('permissions')
  @RequirePermission('users.manage')
  catalog() {
    return ALL_PERMISSIONS.map((key) => ({ key, module: PERMISSIONS[key].module, nameAr: PERMISSIONS[key].ar, nameEn: PERMISSIONS[key].en }));
  }

  @Get('roles')
  @RequirePermission('users.manage')
  async list() {
    const roles = await this.prisma.role.findMany({
      include: { permissions: true, _count: { select: { users: true } } },
      orderBy: [{ isSystem: 'desc' }, { createdAt: 'asc' }],
    });
    return roles.map((r) => ({
      id: r.id,
      key: r.key,
      nameAr: r.nameAr,
      nameEn: r.nameEn,
      isSystem: r.isSystem,
      maxDiscountPercent: r.maxDiscountPercent?.toString() ?? null,
      permissions: r.key === 'SUPER_ADMIN' ? ALL_PERMISSIONS : r.permissions.map((p) => p.permissionKey),
      userCount: r._count.users,
    }));
  }

  private assertGrantable(actor: AuthUser, permissions: PermissionKey[]) {
    if (actor.isSuperAdmin) return;
    const missing = permissions.filter((p) => !actor.permissions.has(p));
    if (missing.length) throw new AppError('FORBIDDEN', 'لا يمكنك منح صلاحيات لا تملكها', HttpStatus.FORBIDDEN, { missing });
  }

  @Post('roles')
  @RequirePermission('users.manage')
  async create(@CurrentUser() actor: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    const input = parse(roleSchema, body);
    this.assertGrantable(actor, input.permissions);
    const role = await this.prisma.$transaction(async (tx) => {
      const r = await tx.role.create({
        data: {
          key: `CUSTOM_${randomBytes(4).toString('hex').toUpperCase()}`,
          nameAr: input.nameAr,
          nameEn: input.nameEn,
          maxDiscountPercent: input.maxDiscountPercent ? new Prisma.Decimal(input.maxDiscountPercent) : null,
          permissions: { create: [...new Set(input.permissions)].map((permissionKey) => ({ permissionKey })) },
        },
      });
      await this.audit.record(tx, auditCtx(req), { action: 'role.create', entityType: 'Role', entityId: r.id, after: input });
      return r;
    });
    return { id: role.id };
  }

  @Patch('roles/:id')
  @RequirePermission('users.manage')
  async update(@CurrentUser() actor: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    const roleId = parse(uuid, id);
    const role = await this.prisma.role.findUnique({ where: { id: roleId }, include: { permissions: true } });
    if (!role) throw notFound('الدور');
    if (role.key === 'SUPER_ADMIN') throw forbidden('دور مدير النظام يملك كل الصلاحيات ولا يمكن تعديله');
    const input = parse(roleSchema, body);
    this.assertGrantable(actor, input.permissions);
    await this.prisma.$transaction(async (tx) => {
      await tx.role.update({
        where: { id: roleId },
        data: {
          nameAr: input.nameAr,
          nameEn: input.nameEn,
          maxDiscountPercent: input.maxDiscountPercent ? new Prisma.Decimal(input.maxDiscountPercent) : null,
        },
      });
      await tx.rolePermission.deleteMany({ where: { roleId } });
      await tx.rolePermission.createMany({ data: [...new Set(input.permissions)].map((permissionKey) => ({ roleId, permissionKey })) });
      await this.audit.record(tx, auditCtx(req), {
        action: 'role.update',
        entityType: 'Role',
        entityId: roleId,
        before: { nameAr: role.nameAr, permissions: role.permissions.map((p) => p.permissionKey), maxDiscountPercent: role.maxDiscountPercent },
        after: input,
      });
    });
    return { ok: true };
  }

  @Delete('roles/:id')
  @RequirePermission('users.manage')
  async remove(@Param('id') id: string, @Req() req: AppRequest) {
    const roleId = parse(uuid, id);
    const role = await this.prisma.role.findUnique({ where: { id: roleId }, include: { _count: { select: { users: true } } } });
    if (!role) throw notFound('الدور');
    if (role.isSystem) throw forbidden('لا يمكن حذف الأدوار الأساسية');
    if (role._count.users > 0) throw conflict('ROLE_IN_USE', 'الدور مستخدم، انقل المستخدمين لدور آخر أولًا');
    await this.prisma.$transaction(async (tx) => {
      await tx.role.delete({ where: { id: roleId } });
      await this.audit.record(tx, auditCtx(req), { action: 'role.delete', entityType: 'Role', entityId: roleId, before: { nameAr: role.nameAr } });
    });
    return { ok: true };
  }

  @Get('branches')
  @RequirePermission('users.manage')
  branches() {
    return this.prisma.branch.findMany({ orderBy: { code: 'asc' }, select: { id: true, code: true, nameAr: true, nameEn: true, status: true } });
  }
}
