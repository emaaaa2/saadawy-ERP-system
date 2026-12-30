import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { AppRequest, AuthUser } from '../auth/auth.types';
import { auditCtx, CurrentUser, RequirePermission } from '../auth/decorators';
import { AppError } from '../common/errors';
import { parse, uuid } from '../common/validation';
import { editInvoiceSchema, InvoiceEditService } from './invoice-edit.service';
import { cancelSchema, listReturnsSchema, returnLookupSchema, returnSchema, returnWithoutInvoiceSchema, ReturnsService } from './returns.service';
import { heldSchema, listInvoicesSchema, saleSchema, SalesService } from './sales.service';
import { DEVICE_HEADER } from './shifts.service';

/** Every money-moving POST from the till must carry a client-generated Idempotency-Key (UUID). */
function idempotencyKey(req: AppRequest) {
  const key = req.header('idempotency-key');
  if (!key || !z.string().uuid().safeParse(key).success) {
    throw new AppError('IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header (UUID) is required', HttpStatus.BAD_REQUEST);
  }
  return key;
}

const ctxOf = (req: AppRequest) => ({ ...auditCtx(req), deviceId: req.header(DEVICE_HEADER) ?? null });

@Controller()
export class PosController {
  constructor(
    private readonly sales: SalesService,
    private readonly returns: ReturnsService,
    private readonly edits: InvoiceEditService,
  ) {}

  @Get('pos/payment-methods')
  methods() {
    return this.sales.paymentMethods();
  }

  @Get('pos/salespeople')
  @RequirePermission('sales.invoice.create')
  salespeople(@CurrentUser() user: AuthUser, @Req() req: AppRequest) {
    return this.sales.salespeople(user, req.header(DEVICE_HEADER));
  }

  @Get('pos/next-number')
  @RequirePermission('sales.invoice.create')
  nextNumber(@CurrentUser() user: AuthUser, @Req() req: AppRequest) {
    return this.sales.nextInvoiceNumber(user, req.header(DEVICE_HEADER));
  }

  @Post('pos/invoices')
  @RequirePermission('sales.invoice.create')
  async sell(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest, @Res({ passthrough: true }) res: Response) {
    const r = await this.sales.create(user, ctxOf(req), req.header(DEVICE_HEADER), idempotencyKey(req), parse(saleSchema, body));
    // A replay answers 200 with the original invoice; a new sale answers 201.
    res.status(r.replayed ? 200 : 201);
    return r.invoice;
  }

  @Post('pos/held')
  @RequirePermission('sales.invoice.create')
  hold(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.sales.hold(user, ctxOf(req), req.header(DEVICE_HEADER), parse(heldSchema, body));
  }

  @Get('pos/held')
  @RequirePermission('sales.invoice.create')
  held(@CurrentUser() user: AuthUser, @Req() req: AppRequest) {
    return this.sales.heldList(user, req.header(DEVICE_HEADER));
  }

  @Delete('pos/held/:id')
  @RequirePermission('sales.invoice.create')
  cancelHeld(@CurrentUser() user: AuthUser, @Param('id') id: string, @Req() req: AppRequest) {
    return this.sales.cancelHeld(user, ctxOf(req), parse(uuid, id));
  }

  @Get('invoices')
  @RequirePermission('sales.invoice.view')
  list(@CurrentUser() user: AuthUser, @Query() query: unknown) {
    return this.sales.list(user, parse(listInvoicesSchema, query));
  }

  @Get('invoices/:id')
  @RequirePermission('sales.invoice.view')
  get(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.sales.get(user, parse(uuid, id));
  }

  @Post('invoices/:id/printed')
  @HttpCode(200)
  @RequirePermission('sales.invoice.view')
  printed(@CurrentUser() user: AuthUser, @Param('id') id: string, @Req() req: AppRequest) {
    return this.sales.markPrinted(user, ctxOf(req), parse(uuid, id));
  }

  /** An issued invoice by its exact number, ready for editing (the till's invoice-number box). Admins only. */
  @Get('pos/invoices/by-number/:number')
  @RequirePermission('sales.invoice.edit')
  forEdit(@CurrentUser() user: AuthUser, @Param('number') number: string) {
    return this.edits.byNumber(user, parse(z.string().trim().min(1).max(40), number));
  }

  @Post('invoices/:id/edit')
  @HttpCode(200)
  @RequirePermission('sales.invoice.edit')
  edit(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.edits.edit(user, ctxOf(req), parse(uuid, id), parse(editInvoiceSchema, body));
  }

  /** Permission is checked inside (cancel right OR supervisor approval token). */
  @Post('invoices/:id/cancel')
  @HttpCode(200)
  @RequirePermission('sales.invoice.view')
  cancel(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.returns.cancelInvoice(user, ctxOf(req), req.header(DEVICE_HEADER), parse(uuid, id), parse(cancelSchema, body));
  }

  /** Permission is checked inside (return right OR supervisor approval token). */
  @Post('returns')
  @RequirePermission('sales.invoice.view')
  createReturn(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.returns.create(user, ctxOf(req), req.header(DEVICE_HEADER), idempotencyKey(req), parse(returnSchema, body));
  }

  /** Return by item code without an invoice: always needs a fresh supervisor approval (checked inside). */
  @Post('returns/without-invoice')
  @RequirePermission('sales.invoice.view')
  createReturnWithoutInvoice(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.returns.createWithoutInvoice(user, ctxOf(req), req.header(DEVICE_HEADER), idempotencyKey(req), parse(returnWithoutInvoiceSchema, body));
  }

  /** Item code or barcode → the item and the invoices it can still be returned from. */
  @Get('returns/by-item')
  @RequirePermission('sales.invoice.view')
  returnsByItem(@CurrentUser() user: AuthUser, @Query() query: unknown) {
    return this.returns.byItem(user, parse(returnLookupSchema, query));
  }

  @Get('returns')
  @RequirePermission('sales.invoice.view')
  listReturns(@CurrentUser() user: AuthUser, @Query() query: unknown) {
    return this.returns.list(user, parse(listReturnsSchema, query));
  }

  @Get('returns/:id')
  @RequirePermission('sales.invoice.view')
  getReturn(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.returns.get(user, parse(uuid, id));
  }

  @Get('customers/search')
  @RequirePermission('sales.invoice.create')
  searchCustomers(@Query('q') q: string) {
    return this.sales.searchCustomers(parse(z.string().trim().min(1).max(60), q));
  }

  @Post('customers/quick')
  @RequirePermission('customers.manage')
  quickCustomer(@Body() body: unknown, @Req() req: AppRequest) {
    return this.sales.quickCreateCustomer(auditCtx(req), parse(z.object({ name: z.string().trim().min(1, 'أدخل الاسم').max(120), phone: z.string().trim().min(8).max(30) }), body));
  }
}
