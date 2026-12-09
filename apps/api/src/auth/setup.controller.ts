import { Body, Controller, Get, HttpStatus, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { ensureDefaultCashBoxes } from '../finance/cash';
import { AppError } from '../common/errors';
import { parse } from '../common/validation';
import { PrismaService } from '../prisma/prisma.service';
import { AppRequest } from './auth.types';
import { Public } from './decorators';
import { hashPassword, passwordProblems, passwordSchema, usernameSchema } from './password';
import { SessionService, toMe } from './session.service';

const SETUP_LOCK_KEY = 7_340_002;

const setupSchema = z.object({
  companyNameAr: z.string().trim().min(2, 'أدخل اسم الشركة').max(120),
  companyNameEn: z.string().trim().max(120).optional(),
  branchCode: z
    .string()
    .trim()
    .regex(/^[0-9A-Z]{1,10}$/, 'كود الفرع: أرقام أو حروف إنجليزية كبيرة')
    .default('01'),
  branchNameAr: z.string().trim().min(2, 'أدخل اسم الفرع').max(120),
  admin: z.object({
    username: usernameSchema,
    displayName: z.string().trim().min(2, 'أدخل الاسم').max(100),
    password: passwordSchema,
  }),
});

/**
 * First-run setup: only works while the database has no users.
 * Creates the first branch, its storage locations and the Super Admin — no default passwords exist anywhere.
 */
@Controller('setup')
export class SetupController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
  ) {}

  @Public()
  @Get('status')
  async status() {
    return { needsSetup: (await this.prisma.user.count()) === 0 };
  }

  @Public()
  @Post()
  async setup(@Body() body: unknown, @Req() req: AppRequest, @Res({ passthrough: true }) res: Response) {
    if ((await this.prisma.user.count()) > 0) {
      throw new AppError('SETUP_DONE', 'تم إعداد النظام مسبقًا', HttpStatus.CONFLICT);
    }
    const input = parse(setupSchema, body);
    const problem = passwordProblems(input.admin.password, input.admin.username);
    if (problem) {
      throw new AppError('VALIDATION_FAILED', problem, HttpStatus.UNPROCESSABLE_ENTITY, {
        fields: { 'admin.password': problem },
      });
    }
    const passwordHash = await hashPassword(input.admin.password);

    const userId = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SETUP_LOCK_KEY})`;
      if ((await tx.user.count()) > 0) {
        throw new AppError('SETUP_DONE', 'تم إعداد النظام مسبقًا', HttpStatus.CONFLICT);
      }
      const superAdmin = await tx.role.findUniqueOrThrow({ where: { key: 'SUPER_ADMIN' } });
      const branch = await tx.branch.create({
        data: { code: input.branchCode, nameAr: input.branchNameAr },
      });
      await tx.storageLocation.createMany({
        data: [
          { branchId: branch.id, code: `${input.branchCode}-MAIN`, name: 'المخزن الرئيسي', isDefault: true, condition: 'SELLABLE' },
          { branchId: branch.id, code: `${input.branchCode}-DMG`, name: 'مخزن التالف', condition: 'DAMAGED' },
          { branchId: branch.id, code: `${input.branchCode}-EXP`, name: 'مخزن المنتهي الصلاحية', condition: 'EXPIRED' },
        ],
      });
      await ensureDefaultCashBoxes(tx);
      await tx.setting.upsert({
        where: { key: 'general.company' },
        create: { key: 'general.company', value: { nameAr: input.companyNameAr, nameEn: input.companyNameEn ?? null } },
        update: { value: { nameAr: input.companyNameAr, nameEn: input.companyNameEn ?? null } },
      });
      const user = await tx.user.create({
        data: {
          username: input.admin.username,
          displayName: input.admin.displayName,
          passwordHash,
          mustChangePassword: false,
          lastLoginAt: new Date(),
          roles: { create: { roleId: superAdmin.id } },
          branches: { create: { branchId: branch.id } },
        },
      });
      await this.audit.record(tx, { userId: user.id, ip: req.ip, branchId: branch.id }, {
        action: 'system.setup',
        entityType: 'System',
        after: { company: input.companyNameAr, branch: input.branchNameAr, admin: input.admin.username },
      });
      return user.id;
    });

    const { token } = await this.sessions.create(userId, req.ip, req.header('user-agent'));
    this.sessions.setCookies(res, token);
    return toMe((await this.sessions.resolve(token))!, this.sessions.csrfFor(token));
  }
}
