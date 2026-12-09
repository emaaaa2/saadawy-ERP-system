import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { z } from 'zod';
import { AppRequest, AuthUser } from '../auth/auth.types';
import { auditCtx, CurrentUser, RequirePermission } from '../auth/decorators';
import { parse, uuid } from '../common/validation';
import { PurchasesService } from './purchases.service';
import {
  listPurchasesSchema,
  paymentSchema,
  refundSchema,
  purchaseReturnSchema,
  purchaseSchema,
  receiveSchema,
  supplierSchema,
  updatePurchaseSchema,
  updateSupplierSchema,
} from './purchasing.schemas';
import { SuppliersService } from './suppliers.service';

@Controller('suppliers')
export class SuppliersController {
  constructor(private readonly suppliers: SuppliersService) {}

  /** Purchasing staff need the supplier list to create invoices; managing suppliers needs suppliers.manage. */
  @Get()
  @RequirePermission('purchases.manage')
  list(@Query('q') q?: string, @Query('status') status?: string) {
    return this.suppliers.list(q ? parse(z.string().max(60), q) : undefined, status ? parse(z.enum(['ACTIVE', 'INACTIVE']), status) : undefined);
  }

  @Get(':id')
  @RequirePermission('purchases.manage')
  get(@Param('id') id: string) {
    return this.suppliers.get(parse(uuid, id));
  }

  @Post()
  @RequirePermission('suppliers.manage')
  create(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.suppliers.create(user, auditCtx(req), parse(supplierSchema, body));
  }

  @Patch(':id')
  @RequirePermission('suppliers.manage')
  update(@Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.suppliers.update(auditCtx(req), parse(uuid, id), parse(updateSupplierSchema, body));
  }

  @Get(':id/statement')
  @RequirePermission('suppliers.manage')
  statement(@Param('id') id: string, @Query() query: unknown) {
    const q = parse(z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() }), query);
    return this.suppliers.statement(parse(uuid, id), q.from, q.to);
  }

  @Get(':id/payments')
  @RequirePermission('suppliers.manage')
  payments(@Param('id') id: string) {
    return this.suppliers.payments(parse(uuid, id));
  }

  @Post(':id/payments')
  @RequirePermission('suppliers.manage')
  pay(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.suppliers.pay(user, auditCtx(req), parse(uuid, id), parse(paymentSchema, body));
  }

  /** Cash back from a supplier who owes us (after a purchase return). */
  @Post(':id/refunds')
  @RequirePermission('suppliers.manage')
  refund(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.suppliers.refund(user, auditCtx(req), parse(uuid, id), parse(refundSchema, body));
  }
}

@Controller('purchases')
export class PurchasesController {
  constructor(
    private readonly purchases: PurchasesService,
    private readonly suppliers: SuppliersService,
  ) {}

  @Get()
  @RequirePermission('purchases.manage')
  list(@Query() query: unknown) {
    return this.purchases.list(parse(listPurchasesSchema, query));
  }

  @Get(':id')
  @RequirePermission('purchases.manage')
  get(@Param('id') id: string) {
    return this.purchases.get(parse(uuid, id));
  }

  @Post()
  @RequirePermission('purchases.manage')
  create(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.purchases.create(user, auditCtx(req), parse(purchaseSchema, body));
  }

  @Patch(':id')
  @RequirePermission('purchases.manage')
  update(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.purchases.update(user, auditCtx(req), parse(uuid, id), parse(updatePurchaseSchema, body));
  }

  @Post(':id/confirm')
  @HttpCode(200)
  @RequirePermission('purchases.manage')
  confirm(@CurrentUser() user: AuthUser, @Param('id') id: string, @Req() req: AppRequest) {
    return this.purchases.confirm(user, auditCtx(req), parse(uuid, id));
  }

  @Post(':id/receive')
  @HttpCode(200)
  @RequirePermission('purchases.manage', 'inventory.view')
  receive(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.purchases.receive(user, auditCtx(req), parse(uuid, id), parse(receiveSchema, body ?? {}));
  }

  @Post(':id/returns')
  @RequirePermission('purchases.manage')
  returnGoods(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.purchases.returnGoods(user, auditCtx(req), parse(uuid, id), parse(purchaseReturnSchema, body));
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermission('purchases.manage')
  cancel(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: { reason?: string }, @Req() req: AppRequest) {
    return this.purchases.cancel(user, auditCtx(req), parse(uuid, id), typeof body?.reason === 'string' ? body.reason.slice(0, 300) : undefined);
  }

  /** Paying an invoice = a supplier payment applied to that invoice. */
  @Post(':id/payments')
  @RequirePermission('purchases.manage')
  async pay(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    const purchase = await this.purchases.get(parse(uuid, id));
    const input = parse(paymentSchema, { ...(body as object), purchaseId: purchase.id });
    return this.suppliers.pay(user, auditCtx(req), purchase.supplierId, input);
  }
}
