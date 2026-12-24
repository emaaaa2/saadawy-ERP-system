import { Body, Controller, Get, HttpStatus, Injectable, Param, Patch, Put, Req } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AppRequest } from '../auth/auth.types';
import { auditCtx, RequirePermission } from '../auth/decorators';
import { AppError } from '../common/errors';
import { notFound, parse, uuid } from '../common/validation';
import { env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Typed settings registry (R27). Values live in the `settings` table; anything not saved yet falls back to the
 * defaults below, so nothing operational is hard-coded in the business logic.
 */
export const SETTINGS = {
  /** General section: shown on receipts, payslips and exported reports. Setup saves nameAr/nameEn first. */
  'general.company': {
    schema: z.object({
      nameAr: z.string().trim().min(1).max(120),
      nameEn: z.string().trim().max(120).nullable().default(null),
      phone: z.string().trim().max(40).default(''),
      address: z.string().trim().max(300).default(''),
      taxNumber: z.string().trim().max(40).default(''),
      commercialRegister: z.string().trim().max(40).default(''),
      website: z.string().trim().max(200).default(''),
    }),
    default: { nameAr: 'سعداوي', nameEn: 'Saadawy' as string | null, phone: '', address: '', taxNumber: '', commercialRegister: '', website: '' },
  },
  /** POS section. A return window of 0 means no limit (no policy is assumed until the owner sets one). */
  'pos.rules': {
    schema: z.object({
      autoPrintReceipt: z.boolean(),
      returnWindowDays: z.number().int().min(0).max(365),
    }),
    default: { autoPrintReceipt: false, returnWindowDays: 0 },
  },
  /** Shipping section. freeShippingFrom = 0 turns free shipping off. */
  'shipping.rules': {
    schema: z.object({
      freeShippingFrom: z.number().min(0).max(10000000),
    }),
    default: { freeShippingFrom: 0 },
  },
  /** System section: sign-in protection. Defaults come from the server configuration (.env). */
  'system.security': {
    schema: z.object({
      loginMaxAttempts: z.number().int().min(3).max(20),
      loginLockMinutes: z.number().int().min(1).max(1440),
      sessionTtlHours: z.number().int().min(1).max(72),
    }),
    default: () => ({ loginMaxAttempts: env().LOGIN_MAX_ATTEMPTS, loginLockMinutes: env().LOGIN_LOCK_MINUTES, sessionTtlHours: Math.round(env().SESSION_TTL_HOURS) }),
  },
  /**
   * Website sync switches (phase 16). Off until the owner turns it on; the connection itself comes from .env.
   * Each direction can be stopped on its own.
   */
  'sync.website': {
    schema: z.object({
      enabled: z.boolean(),
      pushStock: z.boolean(),
      pushPrices: z.boolean(),
      pullOrders: z.boolean(),
      pushOrderStatus: z.boolean(),
      /** Purchase vouchers usable on the website too. Needs the website's orders: that is how the shop learns one was used. */
      vouchers: z.boolean().default(false),
    }).refine((v) => !v.vouchers || v.pullOrders, 'قسائم الموقع محتاجة "استقبال أوردرات الموقع" يكون شغال'),
    default: { enabled: false, pushStock: true, pushPrices: true, pullOrders: true, pushOrderStatus: true, vouchers: false },
  },
  /**
   * Backup policy (phase 17, R28). Automatic backups are on by default; they start once BACKUP_ENCRYPTION_KEY is set
   * in .env. Only users with "backup.manage" may change this.
   */
  'backup.policy': {
    schema: z.object({
      enabled: z.boolean(),
      everyMinutes: z.number().int().min(15).max(1440),
      keepHours: z.number().int().min(1).max(720),
      keepDays: z.number().int().min(0).max(365),
      keepWeeks: z.number().int().min(0).max(260),
      keepManualDays: z.number().int().min(1).max(3650),
      includeFiles: z.boolean(),
      secondary: z.boolean(),
      cloud: z.boolean(),
      cloudEveryHours: z.number().int().min(1).max(168),
      /** Automatic restore test of the newest archive into a scratch database. 0 = off. */
      verifyEveryDays: z.number().int().min(0).max(90),
    }),
    default: { enabled: true, everyMinutes: 60, keepHours: 48, keepDays: 30, keepWeeks: 12, keepManualDays: 90, includeFiles: true, secondary: true, cloud: true, cloudEveryHours: 24, verifyEveryDays: 7 },
  },
  'product.expiryWarningDays': {
    schema: z.number().int().min(1).max(730),
    default: 60,
  },
  'product.websiteReserveQty': {
    schema: z.number().int().min(0).max(100000),
    default: 0,
  },
  /**
   * Payroll formulas (R21, D17). Daily wage = salary ÷ daysPerMonth, hourly = daily ÷ dailyHours.
   * No deduction or bonus policy is assumed: every rule starts disabled until the owner turns it on.
   */
  'payroll.rules': {
    schema: z.object({
      daysPerMonth: z.number().int().min(20).max(31),
      dailyHours: z.number().min(1).max(24),
      monthlyLeaveDays: z.number().int().min(0).max(31),
      /** Paid annual leave per year (employees can override). Defaulted so settings saved before it still parse. */
      annualLeaveDays: z.number().int().min(0).max(60).default(21),
      /** Used to work out late minutes when only the check-in time is recorded. */
      workStart: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      absence: z.object({ enabled: z.boolean(), days: z.number().min(0).max(5) }),
      late: z.object({ enabled: z.boolean(), graceMinutes: z.number().int().min(0).max(240), multiplier: z.number().min(0).max(10) }),
      overtime: z.object({ enabled: z.boolean(), multiplier: z.number().min(0).max(10) }),
      excessLeave: z.object({ enabled: z.boolean() }),
      commission: z.object({ enabled: z.boolean() }),
    }),
    default: {
      daysPerMonth: 30,
      dailyHours: 12,
      monthlyLeaveDays: 4,
      annualLeaveDays: 21,
      workStart: '10:00',
      absence: { enabled: false, days: 1 },
      late: { enabled: false, graceMinutes: 0, multiplier: 1 },
      overtime: { enabled: false, multiplier: 1 },
      excessLeave: { enabled: false },
      commission: { enabled: false },
    },
  },
  'printing.receipt': {
    schema: z.object({
      paper: z.enum(['80', '58', 'A4']).default('80'),
      showLogo: z.boolean().default(true),
      header: z.string().max(300).default(''),
      footer: z.string().max(300).default('شكرًا لزيارتكم'),
      showCashier: z.boolean().default(true),
      returnPolicy: z.string().max(300).default(''),
      /** QR code printed at the foot of the receipt (see qr.service); null = none. */
      qrLinkId: z.string().uuid().nullable().default(null),
      qrCaption: z.string().max(100).default(''),
    }),
    default: { paper: '80' as const, showLogo: true, header: '', footer: 'شكرًا لزيارتكم', showCashier: true, returnPolicy: '', qrLinkId: null as string | null, qrCaption: '' },
  },
  /** Public address that forwards printed QR codes (<base>/<slug>). Empty = codes carry the final address. Saved through PUT /qr-links/base, which tests it. */
  'qr.redirectBase': {
    schema: z.string().max(200),
    default: '',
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
      // Added later: default keeps previously saved settings valid.
      showLogo: z.boolean().default(false),
      showProductName: z.boolean(),
      showCode: z.boolean(),
      showPrice: z.boolean(),
      showVariant: z.boolean(),
      showBorder: z.boolean().default(true),
      brandText: z.string().max(30),
    }),
    // 3.8 × 2.8 cm sticker printed sideways, like the shop's old one (owner, 2026-12-24). Adjustable in Settings → printing.
    default: {
      widthMm: 28,
      heightMm: 38,
      orientation: 'landscape' as const,
      marginMm: 1,
      gapMm: 2,
      columns: 1,
      barcodeHeightMm: 9,
      fontSizePt: 9,
      showBrandName: false,
      showLogo: false,
      showProductName: true,
      showCode: true,
      showPrice: true,
      showVariant: true,
      showBorder: true,
      brandText: 'Saadawy Store',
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

  private defaults<K extends SettingKey>(key: K): SettingValue<K> {
    const d = SETTINGS[key].default as unknown;
    return (typeof d === 'function' ? (d as () => unknown)() : d) as SettingValue<K>;
  }

  async get<K extends SettingKey>(key: K, tx?: Prisma.TransactionClient): Promise<SettingValue<K>> {
    const row = await (tx ?? this.prisma).setting.findUnique({ where: { key } });
    const def = SETTINGS[key];
    if (!row) return this.defaults(key);
    const parsed = def.schema.safeParse(row.value);
    return (parsed.success ? parsed.data : this.defaults(key)) as SettingValue<K>;
  }

  /** Every setting with its current value (the settings screen). */
  async all() {
    const keys = Object.keys(SETTINGS) as SettingKey[];
    const values = Object.fromEntries(await Promise.all(keys.map(async (k) => [k, await this.get(k)] as const)));
    const branches = await this.prisma.branch.findMany({ orderBy: { code: 'asc' }, select: { id: true, code: true, nameAr: true, nameEn: true, address: true, phone: true, status: true } });
    return { values, branches };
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
      if (key === 'product.websiteReserveQty' && before !== parsed) {
        // What the website may sell changed for every product: queue them all (coalesced with anything queued).
        await tx.$executeRaw`
          INSERT INTO outbox_events (id, topic, "aggregateType", "aggregateId", payload, "coalesceKey", destination, status, attempts, "nextAttemptAt", "createdAt")
          SELECT gen_random_uuid(), 'product.changed', 'Product', p.id, '{}'::jsonb, 'product:' || p.id, 'WEBSITE', 'PENDING', 0, now(), now()
          FROM products p WHERE p."publishOnWebsite" AND p."websiteReserveQty" IS NULL
          ON CONFLICT ("coalesceKey") WHERE status = 'PENDING' AND "coalesceKey" IS NOT NULL DO NOTHING`;
      }
    });
    return parsed;
  }

  /** Branch name, address and phone (printed on receipts). */
  async updateBranch(id: string, body: unknown, ctx: ReturnType<typeof auditCtx>) {
    const input = parse(
      z.object({
        nameAr: z.string().trim().min(1).max(120),
        nameEn: z.string().trim().max(120).nullable().optional(),
        address: z.string().trim().max(300).nullable().optional(),
        phone: z.string().trim().max(40).nullable().optional(),
      }),
      body,
    );
    const branchId = parse(uuid, id);
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.branch.findUnique({ where: { id: branchId } });
      if (!before) throw notFound('الفرع');
      const after = await tx.branch.update({
        where: { id: branchId },
        data: { nameAr: input.nameAr, nameEn: input.nameEn || null, address: input.address || null, phone: input.phone || null },
        select: { id: true, code: true, nameAr: true, nameEn: true, address: true, phone: true, status: true },
      });
      await this.audit.record(tx, ctx, { action: 'branch.update', entityType: 'Branch', entityId: branchId, before, after });
      return after;
    });
  }
}

function assertKey(key: string): SettingKey {
  if (!(key in SETTINGS)) throw new AppError('NOT_FOUND', 'إعداد غير معروف', HttpStatus.NOT_FOUND);
  return key as SettingKey;
}

@Controller('settings')
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  @Get()
  @RequirePermission('settings.manage')
  all() {
    return this.settings.all();
  }

  @Patch('branches/:id')
  @RequirePermission('settings.manage')
  updateBranch(@Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.settings.updateBranch(id, body, auditCtx(req));
  }

  /** Any signed-in user may read operational settings (e.g. label layout for printing). */
  @Get(':key')
  async get(@Param('key') key: string) {
    return { key, value: await this.settings.get(assertKey(key)) };
  }

  @Put(':key')
  @RequirePermission('settings.manage')
  async set(@Param('key') key: string, @Body() body: { value?: unknown }, @Req() req: AppRequest) {
    if (key === 'qr.redirectBase') throw new AppError('VALIDATION_FAILED', 'الرابط الوسيط بيتحفظ من صفحة QR بعد تجربته', HttpStatus.UNPROCESSABLE_ENTITY);
    if (key.startsWith('backup.') && !req.user?.permissions.has('backup.manage')) {
      throw new AppError('FORBIDDEN', 'ليس لديك صلاحية لتنفيذ هذه العملية', HttpStatus.FORBIDDEN, { missing: ['backup.manage'] });
    }
    return { key, value: await this.settings.set(assertKey(key), body?.value, auditCtx(req)) };
  }
}
