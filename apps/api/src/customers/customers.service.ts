import { Body, Controller, Delete, Get, HttpStatus, Injectable, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { normalizeEgyptPhone } from '@saadawy/shared';
import { z } from 'zod';
import { AuditContext, AuditService } from '../audit/audit.service';
import { AppRequest } from '../auth/auth.types';
import { auditCtx, RequirePermission } from '../auth/decorators';
import { AppError } from '../common/errors';
import { nextSequence } from '../common/sequences';
import { conflict, notFound, pagination, parse, uuid } from '../common/validation';
import { PrismaService } from '../prisma/prisma.service';

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null));

export const customerSchema = z.object({
  name: z.string().trim().min(2, 'اكتب اسم العميل').max(120),
  phone: z.string().trim().min(1, 'رقم الهاتف مطلوب').max(30),
  phone2: optionalText(30),
  email: z.string().trim().email('بريد غير صحيح').max(120).optional().nullable().or(z.literal('').transform(() => null)),
  notes: optionalText(1000),
});

export const addressSchema = z.object({
  label: optionalText(60),
  governorate: z.string().trim().min(2, 'اختر المحافظة').max(60),
  area: optionalText(120),
  address: z.string().trim().min(5, 'اكتب العنوان بالتفصيل').max(500),
  isDefault: z.boolean().default(false),
});

const listSchema = pagination.extend({ q: z.string().trim().max(60).optional(), status: z.enum(['ACTIVE', 'INACTIVE']).optional() });

const invalidPhone = (field: string) => new AppError('VALIDATION_FAILED', 'رقم الهاتف غير صحيح', HttpStatus.UNPROCESSABLE_ENTITY, { fields: { [field]: 'رقم الهاتف غير صحيح' } });

/** R17: customers keyed by one normalised phone number, several addresses, full purchase / order history. */
@Injectable()
export class CustomersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  private phones(input: { phone: string; phone2?: string | null }) {
    const phone = normalizeEgyptPhone(input.phone);
    if (!phone) throw invalidPhone('phone');
    let phone2: string | null = null;
    if (input.phone2) {
      phone2 = normalizeEgyptPhone(input.phone2);
      if (!phone2) throw invalidPhone('phone2');
    }
    return { phone, phone2 };
  }

  private async assertPhoneFree(tx: Prisma.TransactionClient, phone: string, exceptId?: string) {
    const other = await tx.customer.findUnique({ where: { phone } });
    if (other && other.id !== exceptId) {
      throw conflict('PHONE_TAKEN', `الرقم مسجل بالفعل للعميل ${other.name} (كود ${other.code})`, { customerId: other.id, code: other.code });
    }
  }

  async list(f: z.infer<typeof listSchema>) {
    const q = f.q?.trim();
    const phone = q ? normalizeEgyptPhone(q) : null;
    const digits = q?.replace(/\D/g, '') ?? '';
    const where: Prisma.CustomerWhereInput = {
      ...(f.status ? { status: f.status } : {}),
      ...(q
        ? {
            OR: [
              { name: { contains: q, mode: 'insensitive' } },
              ...(phone ? [{ phone }, { phone2: phone }] : digits.length >= 3 ? [{ phone: { contains: digits } }] : []),
              ...(/^\d{1,9}$/.test(q) ? [{ code: Number(q) }] : []),
            ],
          }
        : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.customer.count({ where }),
      this.prisma.customer.findMany({
        where,
        orderBy: { code: 'desc' },
        skip: (f.page - 1) * f.pageSize,
        take: f.pageSize,
        include: { addresses: { where: { isDefault: true }, take: 1 }, _count: { select: { salesInvoices: { where: { status: 'POSTED' } }, orders: true } } },
      }),
    ]);
    return { total, page: f.page, pageSize: f.pageSize, items: rows };
  }

  async get(id: string) {
    const c = await this.prisma.customer.findUnique({ where: { id }, include: { addresses: { orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] } } });
    if (!c) throw notFound('العميل');
    const [invoices, orders, totals] = await Promise.all([
      this.prisma.salesInvoice.findMany({
        where: { customerId: id, status: { in: ['POSTED', 'CANCELLED'] } },
        orderBy: { postedAt: 'desc' },
        take: 100,
        select: { id: true, number: true, postedAt: true, channel: true, status: true, grandTotal: true, returnedTotal: true },
      }),
      this.prisma.shippingOrder.findMany({
        where: { customerId: id },
        orderBy: { createdAt: 'desc' },
        take: 100,
        select: { id: true, number: true, createdAt: true, status: true, collectionStatus: true, grandTotal: true, source: true },
      }),
      this.prisma.salesInvoice.aggregate({ where: { customerId: id, status: 'POSTED' }, _sum: { grandTotal: true, returnedTotal: true }, _count: true, _max: { postedAt: true } }),
    ]);
    const spent = (totals._sum.grandTotal ?? new Prisma.Decimal(0)).minus(totals._sum.returnedTotal ?? 0);
    return {
      ...c,
      invoices,
      orders,
      stats: { invoiceCount: totals._count, totalSpent: spent.toFixed(2), lastPurchaseAt: totals._max.postedAt, orderCount: orders.length },
    };
  }

  async create(ctx: AuditContext, input: z.infer<typeof customerSchema>) {
    const { phone, phone2 } = this.phones(input);
    return this.prisma.$transaction(async (tx) => {
      await this.assertPhoneFree(tx, phone);
      const code = Number((await nextSequence(tx, 'CUSTOMER', { padding: 0, start: 1 })).value);
      const c = await tx.customer.create({ data: { code, name: input.name, phone, phone2, email: input.email ?? null, notes: input.notes } });
      await this.audit.record(tx, ctx, { action: 'customer.create', entityType: 'Customer', entityId: c.id, after: { code, name: c.name, phone } });
      return c;
    });
  }

  async update(ctx: AuditContext, id: string, input: Partial<z.infer<typeof customerSchema>> & { status?: 'ACTIVE' | 'INACTIVE' }) {
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.customer.findUnique({ where: { id } });
      if (!before) throw notFound('العميل');
      const data: Prisma.CustomerUpdateInput = {};
      if (input.name !== undefined) data.name = input.name;
      if (input.phone !== undefined) {
        const { phone } = this.phones({ phone: input.phone });
        await this.assertPhoneFree(tx, phone, id);
        data.phone = phone;
      }
      if (input.phone2 !== undefined) data.phone2 = input.phone2 ? this.phones({ phone: input.phone2 }).phone : null;
      if (input.email !== undefined) data.email = input.email ?? null;
      if (input.notes !== undefined) data.notes = input.notes;
      if (input.status !== undefined) data.status = input.status;
      const after = await tx.customer.update({ where: { id }, data });
      await this.audit.record(tx, ctx, {
        action: 'customer.update',
        entityType: 'Customer',
        entityId: id,
        before: { name: before.name, phone: before.phone, phone2: before.phone2, email: before.email, status: before.status },
        after: { name: after.name, phone: after.phone, phone2: after.phone2, email: after.email, status: after.status },
      });
      return after;
    });
  }

  async addAddress(ctx: AuditContext, customerId: string, input: z.infer<typeof addressSchema>) {
    return this.prisma.$transaction(async (tx) => {
      const c = await tx.customer.findUnique({ where: { id: customerId }, include: { addresses: { select: { id: true } } } });
      if (!c) throw notFound('العميل');
      const isDefault = input.isDefault || c.addresses.length === 0;
      if (isDefault) await tx.customerAddress.updateMany({ where: { customerId }, data: { isDefault: false } });
      const a = await tx.customerAddress.create({ data: { customerId, label: input.label, governorate: input.governorate, area: input.area, address: input.address, isDefault } });
      await this.audit.record(tx, ctx, { action: 'customer.address_add', entityType: 'Customer', entityId: customerId, after: a });
      return a;
    });
  }

  async updateAddress(ctx: AuditContext, id: string, input: Partial<z.infer<typeof addressSchema>>) {
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.customerAddress.findUnique({ where: { id } });
      if (!before) throw notFound('العنوان');
      if (input.isDefault) await tx.customerAddress.updateMany({ where: { customerId: before.customerId }, data: { isDefault: false } });
      const after = await tx.customerAddress.update({ where: { id }, data: input });
      await this.audit.record(tx, ctx, { action: 'customer.address_update', entityType: 'Customer', entityId: before.customerId, before, after });
      return after;
    });
  }

  async deleteAddress(ctx: AuditContext, id: string) {
    await this.prisma.$transaction(async (tx) => {
      const a = await tx.customerAddress.findUnique({ where: { id } });
      if (!a) throw notFound('العنوان');
      await tx.customerAddress.delete({ where: { id } });
      if (a.isDefault) {
        const next = await tx.customerAddress.findFirst({ where: { customerId: a.customerId }, orderBy: { createdAt: 'asc' } });
        if (next) await tx.customerAddress.update({ where: { id: next.id }, data: { isDefault: true } });
      }
      await this.audit.record(tx, ctx, { action: 'customer.address_delete', entityType: 'Customer', entityId: a.customerId, before: a });
    });
    return { ok: true };
  }
}

@Controller()
export class CustomersController {
  constructor(private readonly customers: CustomersService) {}

  @Get('customers')
  @RequirePermission('customers.manage')
  list(@Query() q: unknown) {
    return this.customers.list(parse(listSchema, q));
  }

  @Get('customers/:id')
  @RequirePermission('customers.manage')
  get(@Param('id') id: string) {
    return this.customers.get(parse(uuid, id));
  }

  @Post('customers')
  @RequirePermission('customers.manage')
  create(@Body() body: unknown, @Req() req: AppRequest) {
    return this.customers.create(auditCtx(req), parse(customerSchema, body));
  }

  @Patch('customers/:id')
  @RequirePermission('customers.manage')
  update(@Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.customers.update(auditCtx(req), parse(uuid, id), parse(customerSchema.partial().extend({ status: z.enum(['ACTIVE', 'INACTIVE']).optional() }), body));
  }

  @Post('customers/:id/addresses')
  @RequirePermission('customers.manage')
  addAddress(@Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.customers.addAddress(auditCtx(req), parse(uuid, id), parse(addressSchema, body));
  }

  @Patch('customer-addresses/:id')
  @RequirePermission('customers.manage')
  updateAddress(@Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.customers.updateAddress(auditCtx(req), parse(uuid, id), parse(addressSchema.extend({ isDefault: z.boolean().optional() }).partial(), body));
  }

  @Delete('customer-addresses/:id')
  @RequirePermission('customers.manage')
  deleteAddress(@Param('id') id: string, @Req() req: AppRequest) {
    return this.customers.deleteAddress(auditCtx(req), parse(uuid, id));
  }
}
