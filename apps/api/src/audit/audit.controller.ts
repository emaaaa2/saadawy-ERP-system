import { Controller, Get, Query } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { RequirePermission } from '../auth/decorators';
import { pagination, parse } from '../common/validation';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from './audit.service';

const filters = pagination.extend({
  action: z.string().max(80).optional(),
  entityType: z.string().max(60).optional(),
  userId: z.string().uuid().optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

@Controller('audit-logs')
export class AuditController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  @RequirePermission('audit.view')
  async list(@Query() query: unknown) {
    const f = parse(filters, query);
    const where: Prisma.AuditLogWhereInput = {
      ...(f.action ? { action: { startsWith: f.action } } : {}),
      ...(f.entityType ? { entityType: f.entityType } : {}),
      ...(f.userId ? { userId: f.userId } : {}),
      ...(f.from || f.to ? { occurredAt: { ...(f.from ? { gte: f.from } : {}), ...(f.to ? { lte: f.to } : {}) } } : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.auditLog.count({ where }),
      this.prisma.auditLog.findMany({ where, orderBy: { id: 'desc' }, skip: (f.page - 1) * f.pageSize, take: f.pageSize }),
    ]);
    const userIds = [...new Set(rows.map((r) => r.userId).filter((v): v is string => !!v))];
    const users = await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, displayName: true, username: true } });
    const byId = new Map(users.map((u) => [u.id, u]));
    return {
      total,
      page: f.page,
      pageSize: f.pageSize,
      items: rows.map((r) => ({ ...r, id: r.id.toString(), user: r.userId ? byId.get(r.userId) ?? null : null })),
    };
  }

  @Get('verify')
  @RequirePermission('audit.view')
  verify() {
    return this.audit.verifyChain();
  }
}
