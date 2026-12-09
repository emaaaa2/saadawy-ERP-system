import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { AppRequest, AuthUser } from '../auth/auth.types';
import { auditCtx, CurrentUser, RequirePermission } from '../auth/decorators';
import { parse, uuid } from '../common/validation';
import { CarriersService, companySchema, settlementSchema, zoneSchema } from './carriers.service';
import {
  cancelOrderSchema,
  deliverSchema,
  listOrdersSchema,
  noteSchema,
  orderPatchSchema,
  orderPaymentSchema,
  orderSchema,
  OrdersService,
  shipSchema,
  statusSchema,
} from './orders.service';

@Controller()
export class ShippingController {
  constructor(
    private readonly orders: OrdersService,
    private readonly carriers: CarriersService,
  ) {}

  // ── orders ──

  @Get('orders')
  @RequirePermission('shipping.manage')
  list(@CurrentUser() user: AuthUser, @Query() q: unknown) {
    return this.orders.list(user, parse(listOrdersSchema, q));
  }

  @Get('orders/:id')
  @RequirePermission('shipping.manage')
  get(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.orders.get(user, parse(uuid, id));
  }

  @Post('orders')
  @RequirePermission('shipping.manage')
  create(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.orders.create(user, auditCtx(req), parse(orderSchema, body));
  }

  @Patch('orders/:id')
  @RequirePermission('shipping.manage')
  update(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.orders.update(user, auditCtx(req), parse(uuid, id), parse(orderPatchSchema, body));
  }

  @Post('orders/:id/confirm')
  @HttpCode(200)
  @RequirePermission('shipping.manage')
  confirm(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.orders.confirm(user, auditCtx(req), parse(uuid, id), parse(noteSchema, body ?? {}).note);
  }

  @Post('orders/:id/status')
  @HttpCode(200)
  @RequirePermission('shipping.manage')
  status(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.orders.setStatus(user, auditCtx(req), parse(uuid, id), parse(statusSchema, body));
  }

  @Post('orders/:id/ship')
  @HttpCode(200)
  @RequirePermission('shipping.manage')
  ship(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.orders.ship(user, auditCtx(req), parse(uuid, id), parse(shipSchema, body));
  }

  @Post('orders/:id/deliver')
  @HttpCode(200)
  @RequirePermission('shipping.manage')
  deliver(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.orders.deliver(user, auditCtx(req), parse(uuid, id), parse(deliverSchema, body ?? {}));
  }

  @Post('orders/:id/reject')
  @HttpCode(200)
  @RequirePermission('shipping.manage')
  reject(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.orders.reject(user, auditCtx(req), parse(uuid, id), parse(noteSchema, body ?? {}).note);
  }

  @Post('orders/:id/return')
  @HttpCode(200)
  @RequirePermission('shipping.manage')
  receiveReturn(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.orders.receiveReturn(user, auditCtx(req), parse(uuid, id), parse(noteSchema, body ?? {}).note);
  }

  @Post('orders/:id/cancel')
  @HttpCode(200)
  @RequirePermission('shipping.manage')
  cancel(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.orders.cancel(user, auditCtx(req), parse(uuid, id), parse(cancelOrderSchema, body).reason);
  }

  @Post('orders/:id/payments')
  @RequirePermission('shipping.manage')
  pay(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.orders.addPayment(user, auditCtx(req), parse(uuid, id), parse(orderPaymentSchema, body));
  }

  /** Money leaves a cash box: also needs the right to refund customers. */
  @Post('orders/:id/refunds')
  @RequirePermission('shipping.manage', 'sales.return.create')
  refund(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.orders.refund(user, auditCtx(req), parse(uuid, id), parse(orderPaymentSchema, body));
  }

  // ── carriers & zones ──

  @Get('shipping/companies')
  @RequirePermission('shipping.manage')
  companies() {
    return this.carriers.companies();
  }

  @Post('shipping/companies')
  @RequirePermission('shipping.manage')
  createCompany(@Body() body: unknown, @Req() req: AppRequest) {
    return this.carriers.createCompany(auditCtx(req), parse(companySchema, body));
  }

  @Patch('shipping/companies/:id')
  @RequirePermission('shipping.manage')
  updateCompany(@Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.carriers.updateCompany(auditCtx(req), parse(uuid, id), parse(companySchema.partial(), body));
  }

  @Get('shipping/zones')
  @RequirePermission('shipping.manage')
  zones() {
    return this.carriers.zones();
  }

  @Put('shipping/zones')
  @RequirePermission('shipping.manage', 'settings.manage')
  saveZone(@Body() body: unknown, @Req() req: AppRequest) {
    return this.carriers.saveZone(auditCtx(req), parse(zoneSchema, body));
  }

  // ── settlements (money reaches a cash box: finance right too) ──

  @Get('shipping/settlements/pending')
  @RequirePermission('shipping.manage')
  pending(@Query('companyId') companyId: string) {
    return this.carriers.pending(parse(uuid, companyId));
  }

  @Get('shipping/settlements')
  @RequirePermission('shipping.manage')
  settlements(@Query('companyId') companyId?: string) {
    return this.carriers.settlements(companyId ? parse(uuid, companyId) : undefined);
  }

  @Get('shipping/settlements/:id')
  @RequirePermission('shipping.manage')
  settlement(@Param('id') id: string) {
    return this.carriers.settlement(parse(uuid, id));
  }

  @Post('shipping/settlements')
  @RequirePermission('shipping.manage', 'finance.accounts.manage')
  settle(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.carriers.createSettlement(user, auditCtx(req), parse(settlementSchema, body));
  }
}

