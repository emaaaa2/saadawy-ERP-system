import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AppRequest, AuthUser } from '../auth/auth.types';
import { auditCtx, CurrentUser, RequirePermission } from '../auth/decorators';
import { conflict, notFound, pagination, parse, uuid } from '../common/validation';
import { PrismaService } from '../prisma/prisma.service';
import {
  addBarcodeSchema,
  bulkUpdateSchema,
  createProductSchema,
  listProductsSchema,
  taxonomySchema,
  updateProductSchema,
  updateVariantSchema,
  variantSchema,
} from './catalog.schemas';
import { ProductsService } from './products.service';

@Controller('products')
export class ProductsController {
  constructor(private readonly products: ProductsService) {}

  @Get()
  @RequirePermission('products.view')
  list(@CurrentUser() user: AuthUser, @Query() query: unknown) {
    return this.products.list(user, parse(listProductsSchema, query));
  }

  @Get('lookup')
  @RequirePermission('products.view')
  lookup(@CurrentUser() user: AuthUser, @Query('barcode') barcode: string) {
    return this.products.lookup(user, parse(z.string().trim().min(1).max(64), barcode));
  }

  @Get(':id')
  @RequirePermission('products.view')
  get(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.products.get(user, parse(uuid, id));
  }

  @Post()
  @RequirePermission('products.create')
  create(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.products.create(user, auditCtx(req), parse(createProductSchema, body));
  }

  @Patch(':id')
  @RequirePermission('products.update')
  update(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.products.update(user, auditCtx(req), parse(uuid, id), parse(updateProductSchema, body));
  }

  @Post('bulk-update')
  @HttpCode(200)
  @RequirePermission('products.update')
  bulk(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.products.bulkUpdate(user, auditCtx(req), parse(bulkUpdateSchema, body));
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission('products.update')
  archive(@CurrentUser() user: AuthUser, @Param('id') id: string, @Req() req: AppRequest) {
    return this.products.setArchived(user, auditCtx(req), parse(uuid, id), true);
  }

  @Post(':id/restore')
  @HttpCode(200)
  @RequirePermission('products.update')
  restore(@CurrentUser() user: AuthUser, @Param('id') id: string, @Req() req: AppRequest) {
    return this.products.setArchived(user, auditCtx(req), parse(uuid, id), false);
  }

  @Post(':id/variants')
  @RequirePermission('products.update')
  addVariant(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.products.addVariant(user, auditCtx(req), parse(uuid, id), parse(variantSchema, body));
  }

  @Get(':id/movements')
  @RequirePermission('inventory.view')
  movements(@Param('id') id: string, @Query() query: unknown) {
    const p = parse(pagination, query);
    return this.products.movements(parse(uuid, id), p.page, p.pageSize);
  }

  @Get(':id/price-history')
  @RequirePermission('products.view')
  async priceHistory(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    const rows = await this.products.priceHistory(parse(uuid, id));
    const showCost = user.permissions.has('products.view_cost');
    return rows.map((r) => (showCost ? r : { ...r, oldCost: undefined, newCost: undefined }));
  }
}

@Controller('variants')
export class VariantsController {
  constructor(private readonly products: ProductsService) {}

  @Patch(':id')
  @RequirePermission('products.update')
  update(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.products.updateVariant(user, auditCtx(req), parse(uuid, id), parse(updateVariantSchema, body));
  }

  @Post(':id/barcodes')
  @RequirePermission('products.update')
  addBarcode(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.products.addBarcode(user, auditCtx(req), parse(uuid, id), parse(addBarcodeSchema, body));
  }
}

@Controller('barcodes')
export class BarcodesController {
  constructor(private readonly products: ProductsService) {}

  @Delete(':id')
  @RequirePermission('products.update')
  remove(@CurrentUser() user: AuthUser, @Param('id') id: string, @Req() req: AppRequest) {
    return this.products.removeBarcode(user, auditCtx(req), parse(uuid, id));
  }
}

/** Categories (with one level of subcategories) and brands — creatable inline from the product form (R06). */
@Controller()
export class TaxonomyController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Get('categories')
  @RequirePermission('products.view')
  async categories() {
    const all = await this.prisma.category.findMany({
      where: { status: { not: 'ARCHIVED' } },
      orderBy: [{ sortOrder: 'asc' }, { nameAr: 'asc' }],
      include: { _count: { select: { products: true, subProducts: true } } },
    });
    const roots = all.filter((c) => !c.parentId);
    return roots.map((r) => ({
      id: r.id,
      nameAr: r.nameAr,
      nameEn: r.nameEn,
      productCount: r._count.products,
      children: all
        .filter((c) => c.parentId === r.id)
        .map((c) => ({ id: c.id, nameAr: c.nameAr, nameEn: c.nameEn, productCount: c._count.subProducts })),
    }));
  }

  @Post('categories')
  @RequirePermission('products.create')
  async createCategory(@Body() body: unknown, @Req() req: AppRequest) {
    const input = parse(taxonomySchema, body);
    return this.prisma.$transaction(async (tx) => {
      if (input.parentId) {
        const parent = await tx.category.findUnique({ where: { id: input.parentId } });
        if (!parent || parent.parentId) throw conflict('INVALID_PARENT', 'النوع الفرعي يجب أن يتبع نوعًا رئيسيًا');
      }
      const exists = await tx.category.findFirst({ where: { parentId: input.parentId ?? null, nameAr: input.nameAr } });
      if (exists) throw conflict('NAME_TAKEN', 'الاسم موجود بالفعل', { fields: { nameAr: 'الاسم موجود بالفعل' }, id: exists.id });
      const c = await tx.category.create({ data: { nameAr: input.nameAr, nameEn: input.nameEn, parentId: input.parentId ?? null } });
      await this.audit.record(tx, auditCtx(req), { action: 'category.create', entityType: 'Category', entityId: c.id, after: input });
      return c;
    });
  }

  @Patch('categories/:id')
  @RequirePermission('products.update')
  async updateCategory(@Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    const input = parse(taxonomySchema.omit({ parentId: true }), body);
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.category.findUnique({ where: { id: parse(uuid, id) } });
      if (!before) throw notFound('النوع');
      const c = await tx.category.update({ where: { id }, data: { nameAr: input.nameAr, nameEn: input.nameEn } });
      await this.audit.record(tx, auditCtx(req), { action: 'category.update', entityType: 'Category', entityId: id, before, after: input });
      return c;
    });
  }

  @Post('categories/:id/archive')
  @HttpCode(200)
  @RequirePermission('products.update')
  async archiveCategory(@Param('id') id: string, @Req() req: AppRequest) {
    return this.prisma.$transaction(async (tx) => {
      const c = await tx.category.findUnique({
        where: { id: parse(uuid, id) },
        include: { _count: { select: { products: { where: { status: { not: 'ARCHIVED' } } }, subProducts: { where: { status: { not: 'ARCHIVED' } } }, children: true } } },
      });
      if (!c) throw notFound('النوع');
      if (c._count.products + c._count.subProducts > 0) throw conflict('IN_USE', 'النوع مستخدم في أصناف نشطة');
      await tx.category.update({ where: { id }, data: { status: 'ARCHIVED' } });
      await tx.category.updateMany({ where: { parentId: id }, data: { status: 'ARCHIVED' } });
      await this.audit.record(tx, auditCtx(req), { action: 'category.archive', entityType: 'Category', entityId: id });
      return { ok: true };
    });
  }

  @Get('brands')
  @RequirePermission('products.view')
  async brands() {
    const rows = await this.prisma.brand.findMany({
      where: { status: { not: 'ARCHIVED' } },
      orderBy: { nameAr: 'asc' },
      include: { _count: { select: { products: true } } },
    });
    return rows.map((b) => ({ id: b.id, nameAr: b.nameAr, nameEn: b.nameEn, productCount: b._count.products }));
  }

  @Post('brands')
  @RequirePermission('products.create')
  async createBrand(@Body() body: unknown, @Req() req: AppRequest) {
    const input = parse(taxonomySchema.omit({ parentId: true }), body);
    return this.prisma.$transaction(async (tx) => {
      const exists = await tx.brand.findUnique({ where: { nameAr: input.nameAr } });
      if (exists) throw conflict('NAME_TAKEN', 'البراند موجود بالفعل', { fields: { nameAr: 'البراند موجود بالفعل' }, id: exists.id });
      const b = await tx.brand.create({ data: { nameAr: input.nameAr, nameEn: input.nameEn } });
      await this.audit.record(tx, auditCtx(req), { action: 'brand.create', entityType: 'Brand', entityId: b.id, after: input });
      return b;
    });
  }

  @Patch('brands/:id')
  @RequirePermission('products.update')
  async updateBrand(@Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    const input = parse(taxonomySchema.omit({ parentId: true }), body);
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.brand.findUnique({ where: { id: parse(uuid, id) } });
      if (!before) throw notFound('البراند');
      try {
        const b = await tx.brand.update({ where: { id }, data: { nameAr: input.nameAr, nameEn: input.nameEn } });
        await this.audit.record(tx, auditCtx(req), { action: 'brand.update', entityType: 'Brand', entityId: id, before, after: input });
        return b;
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') throw conflict('NAME_TAKEN', 'البراند موجود بالفعل');
        throw e;
      }
    });
  }

  @Post('brands/:id/archive')
  @HttpCode(200)
  @RequirePermission('products.update')
  async archiveBrand(@Param('id') id: string, @Req() req: AppRequest) {
    return this.prisma.$transaction(async (tx) => {
      const b = await tx.brand.findUnique({
        where: { id: parse(uuid, id) },
        include: { _count: { select: { products: { where: { status: { not: 'ARCHIVED' } } } } } },
      });
      if (!b) throw notFound('البراند');
      if (b._count.products > 0) throw conflict('IN_USE', 'البراند مستخدم في أصناف نشطة');
      await tx.brand.update({ where: { id }, data: { status: 'ARCHIVED' } });
      await this.audit.record(tx, auditCtx(req), { action: 'brand.archive', entityType: 'Brand', entityId: id });
      return { ok: true };
    });
  }
}
