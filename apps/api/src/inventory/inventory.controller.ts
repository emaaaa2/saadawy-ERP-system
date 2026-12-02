import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import { z } from 'zod';
import { AppRequest, AuthUser } from '../auth/auth.types';
import { auditCtx, CurrentUser, RequirePermission } from '../auth/decorators';
import { adjustmentSchema } from '../catalog/catalog.schemas';
import { pagination, parse, uuid } from '../common/validation';
import { InventoryService } from './inventory.service';
import { approveSchema, countSchema, createStocktakeSchema, StocktakeService } from './stocktake.service';

@Controller('inventory')
export class InventoryController {
  constructor(private readonly inventory: InventoryService) {}

  @Get('summary')
  @RequirePermission('inventory.view')
  summary(@CurrentUser() user: AuthUser) {
    return this.inventory.summary().then((s) =>
      // Stock value at cost is sensitive (R22): hidden without products.view_cost.
      user.permissions.has('products.view_cost') ? s : { ...s, costValue: null },
    );
  }

  @Get('locations')
  @RequirePermission('inventory.view')
  locations(@CurrentUser() user: AuthUser) {
    return this.inventory.locations(user);
  }

  @Get('expiry')
  @RequirePermission('inventory.view')
  expiry(@Query() query: unknown) {
    const q = parse(
      z.object({ withinDays: z.coerce.number().int().min(0).max(3650).optional(), includeExpired: z.enum(['true', 'false']).default('true') }),
      query,
    );
    return this.inventory.expiry(q.withinDays, q.includeExpired === 'true');
  }

  @Post('adjustments')
  @RequirePermission('inventory.manage')
  adjust(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.inventory.adjust(user, auditCtx(req), parse(adjustmentSchema, body));
  }

  @Get('adjustments')
  @RequirePermission('inventory.view')
  adjustments(@Query() query: unknown) {
    const p = parse(pagination, query);
    return this.inventory.adjustments(p.page, p.pageSize);
  }

  @Get('adjustments/:id')
  @RequirePermission('inventory.view')
  adjustment(@Param('id') id: string) {
    return this.inventory.adjustmentDetail(parse(uuid, id));
  }
}

@Controller('stocktakes')
export class StocktakesController {
  constructor(private readonly stocktakes: StocktakeService) {}

  @Get()
  @RequirePermission('stocktake.count')
  list() {
    return this.stocktakes.list();
  }

  @Post()
  @RequirePermission('stocktake.count')
  create(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.stocktakes.create(user, auditCtx(req), parse(createStocktakeSchema, body));
  }

  @Get(':id')
  @RequirePermission('stocktake.count')
  get(@Param('id') id: string) {
    return this.stocktakes.get(parse(uuid, id));
  }

  @Post(':id/counts')
  @HttpCode(200)
  @RequirePermission('stocktake.count')
  count(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.stocktakes.count(user, parse(uuid, id), parse(countSchema, body));
  }

  @Post(':id/submit')
  @HttpCode(200)
  @RequirePermission('stocktake.count')
  submit(@CurrentUser() user: AuthUser, @Param('id') id: string, @Req() req: AppRequest) {
    return this.stocktakes.submit(user, auditCtx(req), parse(uuid, id));
  }

  @Post(':id/reopen')
  @HttpCode(200)
  @RequirePermission('stocktake.count')
  reopen(@Param('id') id: string, @Req() req: AppRequest) {
    return this.stocktakes.reopen(auditCtx(req), parse(uuid, id));
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermission('stocktake.approve')
  cancel(@Param('id') id: string, @Req() req: AppRequest) {
    return this.stocktakes.cancel(auditCtx(req), parse(uuid, id));
  }

  @Post(':id/approve')
  @HttpCode(200)
  @RequirePermission('stocktake.approve')
  approve(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.stocktakes.approve(user, auditCtx(req), parse(uuid, id), parse(approveSchema, body ?? {}));
  }
}
