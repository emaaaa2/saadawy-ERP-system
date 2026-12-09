import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join, normalize, resolve, sep } from 'node:path';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  Res,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AppRequest, AuthUser } from '../auth/auth.types';
import { auditCtx, CurrentUser, RequirePermission } from '../auth/decorators';
import { AppError } from '../common/errors';
import { conflict, notFound, parse, uuid } from '../common/validation';
import { env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { ImportExportService, importFileSchema } from './import-export.service';

type UploadedBlob = { buffer: Buffer; originalname: string; size: number; mimetype: string };

const MAX_IMAGE = 5 * 1024 * 1024;
const MAX_SHEET = 10 * 1024 * 1024;

/** Detects the real image type from the file's first bytes — the browser-sent MIME type is not trusted. */
function sniffImage(buf: Buffer): 'jpg' | 'png' | 'webp' | null {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length > 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return null;
}

function storagePath(relative: string) {
  const root = resolve(env().STORAGE_DIR);
  const full = resolve(root, normalize(relative));
  if (!full.startsWith(root + sep)) throw new AppError('FORBIDDEN', 'مسار غير مسموح', HttpStatus.FORBIDDEN);
  return full;
}

@Controller()
export class ProductFilesController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly io: ImportExportService,
  ) {}

  // ── images ──

  @Post('products/:id/images')
  @RequirePermission('products.update')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_IMAGE, files: 1 } }))
  async uploadImage(@Param('id') id: string, @UploadedFile() file: UploadedBlob | undefined, @Req() req: AppRequest) {
    const productId = parse(uuid, id);
    if (!file) throw new AppError('VALIDATION_FAILED', 'اختر صورة', HttpStatus.UNPROCESSABLE_ENTITY);
    const ext = sniffImage(file.buffer);
    if (!ext) throw new AppError('INVALID_IMAGE', 'الصورة يجب أن تكون JPG أو PNG أو WEBP', HttpStatus.UNPROCESSABLE_ENTITY);
    const product = await this.prisma.product.findUnique({ where: { id: productId }, include: { images: true } });
    if (!product) throw notFound('الصنف');
    if (product.images.length >= 12) throw conflict('TOO_MANY_IMAGES', 'الحد الأقصى 12 صورة للصنف');
    const relative = join('products', productId, `${randomUUID()}.${ext}`);
    const full = storagePath(relative);
    await mkdir(resolve(full, '..'), { recursive: true });
    await writeFile(full, file.buffer);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const img = await tx.productImage.create({
          data: { productId, path: relative.split(sep).join('/'), isPrimary: product.images.length === 0, sortOrder: product.images.length },
        });
        await this.audit.record(tx, auditCtx(req), { action: 'product.image_add', entityType: 'Product', entityId: productId, after: { imageId: img.id } });
        return img;
      });
    } catch (e) {
      await unlink(full).catch(() => undefined);
      throw e;
    }
  }

  @Post('product-images/:id/primary')
  @HttpCode(200)
  @RequirePermission('products.update')
  async makePrimary(@Param('id') id: string, @Req() req: AppRequest) {
    const img = await this.prisma.productImage.findUnique({ where: { id: parse(uuid, id) } });
    if (!img) throw notFound('الصورة');
    await this.prisma.$transaction(async (tx) => {
      await tx.productImage.updateMany({ where: { productId: img.productId }, data: { isPrimary: false } });
      await tx.productImage.update({ where: { id }, data: { isPrimary: true } });
      await this.audit.record(tx, auditCtx(req), { action: 'product.image_primary', entityType: 'Product', entityId: img.productId, after: { imageId: id } });
    });
    return { ok: true };
  }

  @Delete('product-images/:id')
  @RequirePermission('products.update')
  async deleteImage(@Param('id') id: string, @Req() req: AppRequest) {
    const img = await this.prisma.productImage.findUnique({ where: { id: parse(uuid, id) } });
    if (!img) throw notFound('الصورة');
    await this.prisma.$transaction(async (tx) => {
      await tx.productImage.delete({ where: { id } });
      await tx.productVariant.updateMany({ where: { productId: img.productId, imagePath: img.path }, data: { imagePath: null } });
      if (img.isPrimary) {
        const next = await tx.productImage.findFirst({ where: { productId: img.productId }, orderBy: { sortOrder: 'asc' } });
        if (next) await tx.productImage.update({ where: { id: next.id }, data: { isPrimary: true } });
      }
      await this.audit.record(tx, auditCtx(req), { action: 'product.image_delete', entityType: 'Product', entityId: img.productId, before: { path: img.path } });
    });
    await unlink(storagePath(img.path)).catch(() => undefined);
    return { ok: true };
  }

  /** Variant picture = one of the product's pictures (R07). */
  @Post('variants/:id/image')
  @HttpCode(200)
  @RequirePermission('products.update')
  async variantImage(@Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    const { imageId } = parse(z.object({ imageId: z.string().uuid().nullable() }), body);
    const variant = await this.prisma.productVariant.findUnique({ where: { id: parse(uuid, id) } });
    if (!variant) throw notFound('المتغير');
    let path: string | null = null;
    if (imageId) {
      const img = await this.prisma.productImage.findFirst({ where: { id: imageId, productId: variant.productId } });
      if (!img) throw notFound('الصورة');
      path = img.path;
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.productVariant.update({ where: { id }, data: { imagePath: path } });
      await this.audit.record(tx, auditCtx(req), { action: 'variant.image', entityType: 'ProductVariant', entityId: id, after: { imageId } });
    });
    return { ok: true };
  }

  /** Serves stored files to signed-in users only, with path-traversal protection. */
  @Get('files/*path')
  async file(@CurrentUser() user: AuthUser, @Param('path') path: string | string[], @Res({ passthrough: true }) res: Response) {
    const rel = Array.isArray(path) ? path.join('/') : path;
    if (!/^(products|expenses)\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(jpg|png|webp|pdf)$/.test(rel)) throw notFound('الملف');
    // Expense receipts are financial documents: finance users only.
    if (rel.startsWith('expenses/') && !user.permissions.has('finance.expenses.create')) throw notFound('الملف');
    const full = storagePath(rel);
    if (!existsSync(full)) throw notFound('الملف');
    const type = rel.endsWith('.png') ? 'image/png' : rel.endsWith('.webp') ? 'image/webp' : rel.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg';
    res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return new StreamableFile(createReadStream(full), { type });
  }

  // ── import / export ──

  @Get('products-io/template')
  @RequirePermission('products.import_export')
  async template(@Res({ passthrough: true }) res: Response) {
    res.setHeader('Content-Disposition', 'attachment; filename="saadawy-products-template.xlsx"');
    return new StreamableFile(await this.io.template(), { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  }

  @Get('products-io/export')
  @RequirePermission('products.import_export', 'data.export')
  async export(@CurrentUser() user: AuthUser, @Query('format') format: string, @Res({ passthrough: true }) res: Response, @Req() req: AppRequest) {
    const f = parse(z.enum(['xlsx', 'csv']).default('xlsx'), format);
    const buf = await this.io.export(user, f);
    await this.audit.recordStandalone(auditCtx(req), { action: 'product.export', entityType: 'Product', after: { format: f } });
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Disposition', `attachment; filename="saadawy-products-${stamp}.${f}"`);
    return new StreamableFile(buf, { type: f === 'csv' ? 'text/csv; charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  }

  @Post('products-io/preview')
  @HttpCode(200)
  @RequirePermission('products.import_export', 'products.create')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_SHEET, files: 1 } }))
  preview(@UploadedFile() file: UploadedBlob | undefined) {
    if (!file) throw new AppError('VALIDATION_FAILED', 'اختر ملفًا', HttpStatus.UNPROCESSABLE_ENTITY);
    parse(importFileSchema, file);
    return this.io.preview(file);
  }

  @Post('products-io/commit')
  @HttpCode(200)
  @RequirePermission('products.import_export', 'products.create')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_SHEET, files: 1 } }))
  commit(@CurrentUser() user: AuthUser, @UploadedFile() file: UploadedBlob | undefined, @Req() req: AppRequest) {
    if (!file) throw new AppError('VALIDATION_FAILED', 'اختر ملفًا', HttpStatus.UNPROCESSABLE_ENTITY);
    parse(importFileSchema, file);
    return this.io.commit(user, auditCtx(req), file);
  }
}
