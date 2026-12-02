import { Body, Controller, Get, HttpStatus, Injectable, Param, Put, Req } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AppRequest } from '../auth/auth.types';
import { auditCtx, RequirePermission } from '../auth/decorators';
import { AppError } from '../common/errors';
import { parse } from '../common/validation';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Typed settings registry (R27). Values live in the `settings` table; anything not saved yet falls back to the
 * defaults below, so nothing operational is hard-coded in the business logic.
 */
export const SETTINGS = {
  'product.expiryWarningDays': {
    schema: z.number().int().min(1).max(730),
    default: 60,
  },
  'product.websiteReserveQty': {
    schema: z.number().int().min(0).max(100000),
    default: 0,
  },
  'printing.barcodeLabel': {
    schema: z.object({
      widthMm: z.number().min(10).max(120),
      heightMm: z.number().min(10).max(120),
      orientation: z.enum(['portrait', 'landscape']),
      marginMm: z.number().min(0).max(10),
      gapMm: z.number().min(0).max(20),
      columns: z.number().int().min(1).max(6),
      barcodeHeightMm: z.number().min(4).max(60),
      fontSizePt: z.number().min(4).max(16),
      showBrandName: z.boolean(),
      showProductName: z.boolean(),
      showCode: z.boolean(),
      showPrice: z.boolean(),
      showVariant: z.boolean(),
      brandText: z.string().max(30),
    }),
    // Initial 25 × 38 mm sticker (R09); adjustable once the real label stock is confirmed.
    default: {
      widthMm: 38,
      heightMm: 25,
      orientation: 'landscape' as const,
      marginMm: 1,
      gapMm: 2,
      columns: 1,
      barcodeHeightMm: 9,
      fontSizePt: 7,
      showBrandName: true,
      showProductName: true,
      showCode: true,
      showPrice: true,
      showVariant: true,
      brandText: 'SAADAWY',
    },
  },
} as const;

export type SettingKey = keyof typeof SETTINGS;
export type SettingValue<K extends SettingKey> = z.infer<(typeof SETTINGS)[K]['schema']>;

@Injectable()
export class SettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async get<K extends SettingKey>(key: K, tx?: Prisma.TransactionClient): Promise<SettingValue<K>> {
    const row = await (tx ?? this.prisma).setting.findUnique({ where: { key } });
    const def = SETTINGS[key];
    if (!row) return def.default as SettingValue<K>;
    const parsed = def.schema.safeParse(row.value);
    return (parsed.success ? parsed.data : def.default) as SettingValue<K>;
  }

  async set<K extends SettingKey>(key: K, value: unknown, ctx: ReturnType<typeof auditCtx>) {
    const parsed = parse(SETTINGS[key].schema, value);
    const before = await this.get(key);
    await this.prisma.$transaction(async (tx) => {
      await tx.setting.upsert({
        where: { key },
        create: { key, value: parsed as Prisma.InputJsonValue, updatedById: ctx.userId },
        update: { value: parsed as Prisma.InputJsonValue, updatedById: ctx.userId },
      });
      await this.audit.record(tx, ctx, { action: 'settings.update', entityType: 'Setting', entityId: key, before, after: parsed });
    });
    return parsed;
  }
}

function assertKey(key: string): SettingKey {
  if (!(key in SETTINGS)) throw new AppError('NOT_FOUND', 'إعداد غير معروف', HttpStatus.NOT_FOUND);
  return key as SettingKey;
}

@Controller('settings')
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  /** Any signed-in user may read operational settings (e.g. label layout for printing). */
  @Get(':key')
  async get(@Param('key') key: string) {
    return { key, value: await this.settings.get(assertKey(key)) };
  }

  @Put(':key')
  @RequirePermission('settings.manage')
  async set(@Param('key') key: string, @Body() body: { value?: unknown }, @Req() req: AppRequest) {
    return { key, value: await this.settings.set(assertKey(key), body?.value, auditCtx(req)) };
  }
}
