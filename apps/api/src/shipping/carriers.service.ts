import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { money as toMoney, sum } from '@saadawy/shared';
import { z } from 'zod';
import { AuditContext, AuditService } from '../audit/audit.service';
import { AuthUser } from '../auth/auth.types';
import { AppError } from '../common/errors';
import { branchDocument } from '../common/sequences';
import { conflict, notFound } from '../common/validation';
import { ledgerCodeOf, moveMoney } from '../finance/cash';
import { ACCOUNTS, postJournal } from '../finance/ledger';
import { defaultLocation } from '../inventory/inventory.engine';
import { PrismaService } from '../prisma/prisma.service';

const D = (v: { toString(): string } | string | number) => new Prisma.Decimal(v.toString());
const decimal = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d+(\.\d{1,2})?$/.test(v), 'رقم غير صحيح');

export const companySchema = z.object({
  name: z.string().trim().min(2, 'اكتب اسم الشركة').max(80),
  phone: z
    .string()
    .trim()
    .max(30)
    .optional()
    .nullable()
    .transform((v) => v || null),
  codFeePercent: decimal.optional().nullable(),
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
});

export const zoneSchema = z.object({
  governorate: z.string().trim().min(2).max(60),
  customerFee: decimal,
  carrierCost: decimal,
  isActive: z.boolean().default(true),
});

export const settlementSchema = z.object({
  companyId: z.string().uuid(),
  settlementDate: z.coerce.date(),
  accountId: z.string().uuid(),
  lines: z
    .array(z.object({ orderId: z.string().uuid(), collected: decimal, fee: decimal.default('0') }))
    .min(1, 'اختر أوردر واحد على الأقل')
    .max(500),
});

/** Order states a carrier settlement can close: something was delivered, or the parcel came back / was refused. */
const SETTLEABLE = ['DELIVERED', 'RETURNED_PARTIAL', 'RETURNED_FULL', 'REJECTED'] as const;

@Injectable()
export class CarriersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  // ───────────────────────── companies ─────────────────────────

  async companies() {
    const [companies, pending] = await Promise.all([
      this.prisma.shippingCompany.findMany({ orderBy: { name: 'asc' } }),
      this.prisma.shippingOrder.groupBy({
        by: ['shippingCompanyId'],
        where: { collectionStatus: 'PENDING_WITH_CARRIER' },
        _sum: { codDue: true },
        _count: true,
      }),
    ]);
    const withCarrier = await this.prisma.shippingOrder.groupBy({ by: ['shippingCompanyId'], where: { status: { in: ['SHIPPED', 'OUT_FOR_DELIVERY', 'REJECTED'] } }, _count: true });
    return companies.map((c) => {
      const p = pending.find((x) => x.shippingCompanyId === c.id);
      return {
        ...c,
        pendingCod: (p?._sum.codDue ?? D(0)).toFixed(2),
        pendingCount: p?._count ?? 0,
        inTransit: withCarrier.find((x) => x.shippingCompanyId === c.id)?._count ?? 0,
      };
    });
  }

  async createCompany(ctx: AuditContext, input: z.infer<typeof companySchema>) {
    return this.prisma.$transaction(async (tx) => {
      if (await tx.shippingCompany.findUnique({ where: { name: input.name } })) throw conflict('NAME_TAKEN', 'يوجد شركة شحن بنفس الاسم');
      const c = await tx.shippingCompany.create({ data: { name: input.name, phone: input.phone, codFeePercent: input.codFeePercent ? D(input.codFeePercent) : null } });
      await this.audit.record(tx, ctx, { action: 'carrier.create', entityType: 'ShippingCompany', entityId: c.id, after: input });
      return c;
    });
  }

  async updateCompany(ctx: AuditContext, id: string, input: Partial<z.infer<typeof companySchema>>) {
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.shippingCompany.findUnique({ where: { id } });
      if (!before) throw notFound('شركة الشحن');
      if (input.name && input.name !== before.name && (await tx.shippingCompany.findUnique({ where: { name: input.name } }))) throw conflict('NAME_TAKEN', 'يوجد شركة شحن بنفس الاسم');
      const after = await tx.shippingCompany.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.phone !== undefined ? { phone: input.phone } : {}),
          ...(input.codFeePercent !== undefined ? { codFeePercent: input.codFeePercent ? D(input.codFeePercent) : null } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
        },
      });
      await this.audit.record(tx, ctx, { action: 'carrier.update', entityType: 'ShippingCompany', entityId: id, before: { name: before.name, status: before.status }, after: input });
      return after;
    });
  }

  // ───────────────────────── zones (fee per governorate) ─────────────────────────

  async zones() {
    const zones = await this.prisma.shippingZone.findMany({ where: { area: null }, orderBy: { governorate: 'asc' }, include: { rates: { where: { companyId: null } } } });
    return zones.map((z) => ({ id: z.id, governorate: z.governorate, isActive: z.isActive, customerFee: z.rates[0]?.customerFee.toFixed(2) ?? null, carrierCost: z.rates[0]?.carrierCost.toFixed(2) ?? null }));
  }

  /** One default fee per governorate (customer price + what the carrier usually charges). Upsert by governorate. */
  async saveZone(ctx: AuditContext, input: z.infer<typeof zoneSchema>) {
    return this.prisma.$transaction(async (tx) => {
      let zone = await tx.shippingZone.findFirst({ where: { governorate: input.governorate, area: null } });
      zone = zone
        ? await tx.shippingZone.update({ where: { id: zone.id }, data: { isActive: input.isActive } })
        : await tx.shippingZone.create({ data: { governorate: input.governorate, isActive: input.isActive } });
      const rate = await tx.shippingRate.findFirst({ where: { zoneId: zone.id, companyId: null } });
      const data = { customerFee: D(input.customerFee), carrierCost: D(input.carrierCost) };
      if (rate) await tx.shippingRate.update({ where: { id: rate.id }, data });
      else await tx.shippingRate.create({ data: { zoneId: zone.id, companyId: null, ...data } });
      await this.audit.record(tx, ctx, { action: 'shipping_zone.save', entityType: 'ShippingZone', entityId: zone.id, before: rate ? { customerFee: rate.customerFee.toFixed(2), carrierCost: rate.carrierCost.toFixed(2) } : undefined, after: input });
      return { ok: true };
    });
  }

  // ───────────────────────── settlements ─────────────────────────

  /** Orders of a carrier that still need settling (COD to collect and/or the carrier's fee to book). */
  async pending(companyId: string) {
    const orders = await this.prisma.shippingOrder.findMany({
      where: { shippingCompanyId: companyId, status: { in: [...SETTLEABLE] }, settlementLines: { none: {} } },
      orderBy: { deliveredAt: 'asc' },
      select: { id: true, number: true, status: true, customerName: true, governorate: true, codDue: true, shippingCost: true, collectionStatus: true, deliveredAt: true, shippedAt: true, trackingNumber: true },
    });
    return orders.map((o) => ({ ...o, codDue: o.codDue.toFixed(2), shippingCost: o.shippingCost?.toFixed(2) ?? null }));
  }

  /**
   * The carrier pays what it collected minus its fees (D13). One settlement line per order, ever (unique index): the same
   * COD can never be collected twice. Collected must equal what the order owes — a disputed amount is not settled.
   */
  async createSettlement(user: AuthUser, ctx: AuditContext, input: z.infer<typeof settlementSchema>) {
    return this.prisma.$transaction(async (tx) => {
      const company = await tx.shippingCompany.findUnique({ where: { id: input.companyId } });
      if (!company) throw notFound('شركة الشحن');
      const ids = input.lines.map((l) => l.orderId);
      if (new Set(ids).size !== ids.length) throw new AppError('VALIDATION_FAILED', 'أوردر مكرر في التسوية', HttpStatus.UNPROCESSABLE_ENTITY);
      // Lock the orders: a second settlement of the same orders waits, then finds them settled.
      await tx.$queryRaw`SELECT id FROM shipping_orders WHERE id = ANY(${ids}::uuid[]) FOR UPDATE`;
      const orders = await tx.shippingOrder.findMany({ where: { id: { in: ids } }, include: { settlementLines: { select: { id: true } } } });
      const byId = new Map(orders.map((o) => [o.id, o]));
      for (const [n, l] of input.lines.entries()) {
        const o = byId.get(l.orderId);
        if (!o || o.shippingCompanyId !== company.id) throw new AppError('VALIDATION_FAILED', `السطر ${n + 1}: الأوردر لا يخص ${company.name}`, HttpStatus.UNPROCESSABLE_ENTITY);
        if (o.settlementLines.length) throw conflict('ALREADY_SETTLED', `الأوردر ${o.number} تمت تسويته بالفعل`);
        if (!(SETTLEABLE as readonly string[]).includes(o.status)) throw conflict('ORDER_STATE', `الأوردر ${o.number} لم يُسلَّم أو يرتجع بعد`);
        if (!toMoney(l.collected).equals(toMoney(o.codDue.toString()))) {
          throw conflict('COLLECTED_MISMATCH', `الأوردر ${o.number}: المحصل ${toMoney(l.collected).toFixed(2)} لا يساوي المستحق ${o.codDue.toFixed(2)}`, { orderId: o.id, due: o.codDue.toFixed(2) });
        }
      }
      const collected = sum(input.lines.map((l) => toMoney(l.collected)));
      const fees = sum(input.lines.map((l) => toMoney(l.fee)));
      const net = collected.minus(fees);
      if (collected.isZero() && fees.isZero()) throw new AppError('VALIDATION_FAILED', 'التسوية فارغة', HttpStatus.UNPROCESSABLE_ENTITY);

      const account = await tx.financialAccount.findUnique({ where: { id: input.accountId } });
      if (!account || account.status !== 'ACTIVE') throw notFound('الخزنة');
      const branchCode = account.branchId ? (await tx.branch.findUniqueOrThrow({ where: { id: account.branchId } })).code : (await defaultLocation(tx)).branch.code;
      const number = (await branchDocument(tx, 'SET', branchCode)).formatted;
      const settlementId = crypto.randomUUID();
      const cashCode = await ledgerCodeOf(tx, account.id);
      const journalEntryId = await postJournal(tx, {
        date: input.settlementDate,
        branchId: account.branchId,
        refType: 'SHIPPING_SETTLEMENT',
        refId: settlementId,
        memo: `${number} — ${company.name}`,
        createdById: user.id,
        lines: [
          net.isNegative() ? { account: cashCode, credit: net.abs().toFixed(2) } : { account: cashCode, debit: net.toFixed(2) },
          { account: ACCOUNTS.SHIPPING_FEES, debit: fees.toFixed(2) },
          { account: ACCOUNTS.CARRIER_RECEIVABLES, credit: collected.toFixed(2), shippingCompanyId: company.id },
        ],
      });
      await tx.shippingSettlement.create({
        data: {
          id: settlementId,
          number,
          companyId: company.id,
          settlementDate: input.settlementDate,
          grossCollected: D(collected.toFixed(2)),
          fees: D(fees.toFixed(2)),
          netReceived: D(net.toFixed(2)),
          receivedInAccountId: account.id,
          createdById: user.id,
          lines: { create: input.lines.map((l) => ({ orderId: l.orderId, collected: D(l.collected), fee: D(l.fee) })) },
        },
      });
      if (!net.isZero()) {
        await moveMoney(tx, { accountId: account.id, amount: D(net.toFixed(2)), type: 'CARRIER_SETTLEMENT', refType: 'SHIPPING_SETTLEMENT', refId: settlementId, journalEntryId, description: `${number} — ${company.name}`, userId: user.id });
      }
      for (const l of input.lines) {
        const o = byId.get(l.orderId)!;
        const settled = o.codDue.greaterThan(0);
        await tx.shippingOrder.update({
          where: { id: o.id },
          data: { shippingCost: D(l.fee), ...(settled ? { collectionStatus: 'COLLECTED_FROM_CARRIER' } : {}), version: { increment: 1 } },
        });
        await tx.orderStatusHistory.create({
          data: { orderId: o.id, fromStatus: o.status, toStatus: o.status, collectionStatus: settled ? 'COLLECTED_FROM_CARRIER' : null, note: `تسوية ${number}: محصل ${D(l.collected).toFixed(2)}، رسوم ${D(l.fee).toFixed(2)}`, userId: user.id },
        });
      }
      await this.audit.record(tx, ctx, {
        action: 'carrier.settlement',
        entityType: 'ShippingSettlement',
        entityId: settlementId,
        after: { number, company: company.name, collected: collected.toFixed(2), fees: fees.toFixed(2), net: net.toFixed(2), orders: input.lines.length },
      });
      return { id: settlementId, number, net: net.toFixed(2) };
    });
  }

  async settlements(companyId?: string) {
    const rows = await this.prisma.shippingSettlement.findMany({
      where: companyId ? { companyId } : {},
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: { company: { select: { name: true } }, _count: { select: { lines: true } } },
    });
    const accounts = new Map((await this.prisma.financialAccount.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.receivedInAccountId))] } }, select: { id: true, name: true } })).map((a) => [a.id, a.name]));
    return rows.map((r) => ({ ...r, accountName: accounts.get(r.receivedInAccountId) ?? null }));
  }

  async settlement(id: string) {
    const s = await this.prisma.shippingSettlement.findUnique({
      where: { id },
      include: { company: { select: { name: true } }, lines: { include: { order: { select: { id: true, number: true, customerName: true, status: true } } } } },
    });
    if (!s) throw notFound('التسوية');
    return s;
  }
}
