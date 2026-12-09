import { Controller, Get, HttpStatus, Injectable, Param, Query, Res } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PermissionKey } from '@saadawy/shared';
import ExcelJS from 'exceljs';
import type { Response } from 'express';
import { z } from 'zod';
import { assertBranchAccess } from '../auth/auth.guard';
import type { AuthUser } from '../auth/auth.types';
import { CurrentUser, RequirePermission } from '../auth/decorators';
import { AppError } from '../common/errors';
import { parse } from '../common/validation';
import { accountBalance, ACCOUNTS } from '../finance/ledger';
import { cairoInstant } from '../hr/employees.service';
import { PrismaService } from '../prisma/prisma.service';
import { dailySales, REPORTS } from './report.defs';
import type { Column, ReportContext, ReportDef, ReportFilters, Row } from './report.types';

const cairoToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const filtersSchema = z
  .object({
    from: date.optional(),
    to: date.optional(),
    branchId: z.string().uuid().optional(),
    days: z.coerce.number().int().min(1).max(3650).optional(),
    limit: z.coerce.number().int().min(1).max(5000).default(500),
  })
  .transform((f) => {
    const to = f.to ?? cairoToday();
    const from = f.from ?? `${to.slice(0, 7)}-01`;
    return { ...f, from, to } as ReportFilters;
  })
  .refine((f) => f.from <= f.to, { message: 'تاريخ البداية بعد النهاية', path: ['from'] })
  .refine((f) => Date.parse(f.to) - Date.parse(f.from) <= 3 * 366 * 86_400_000, { message: 'أقصى فترة 3 سنوات', path: ['to'] });

const has = (user: AuthUser, p: PermissionKey) => user.isSuperAdmin || user.permissions.has(p);

@Injectable()
export class ReportsService {
  constructor(private readonly prisma: PrismaService) {}

  private allowed(user: AuthUser, def: ReportDef) {
    return has(user, 'reports.view') && (def.permissions ?? []).every((p) => has(user, p));
  }

  catalog(user: AuthUser) {
    return REPORTS.filter((r) => this.allowed(user, r)).map((r) => ({ key: r.key, group: r.group, ar: r.ar, en: r.en, filters: r.filters }));
  }

  private context(tx: Prisma.TransactionClient, user: AuthUser, f: ReportFilters): ReportContext {
    if (f.branchId) assertBranchAccess(user, f.branchId);
    const ids = user.branches.map((b) => b.id);
    return {
      tx,
      user,
      f,
      start: cairoInstant(f.from, '00:00'),
      end: cairoInstant(addDays(f.to, 1), '00:00'),
      canProfit: has(user, 'reports.view_profit'),
      branch: (column) =>
        f.branchId ? Prisma.sql`AND ${column} = ${f.branchId}::uuid` : user.isSuperAdmin ? Prisma.empty : Prisma.sql`AND ${column} = ANY(${ids}::uuid[])`,
    };
  }

  private visibleColumns(user: AuthUser, def: ReportDef) {
    const profit = has(user, 'reports.view_profit');
    return def.columns.filter((c) => profit || !c.profit);
  }

  async run(user: AuthUser, key: string, f: ReportFilters) {
    const def = REPORTS.find((r) => r.key === key);
    if (!def) throw new AppError('NOT_FOUND', 'التقرير غير موجود', HttpStatus.NOT_FOUND);
    if (!this.allowed(user, def)) throw new AppError('FORBIDDEN', 'ليس لديك صلاحية على هذا التقرير', HttpStatus.FORBIDDEN);
    const columns = this.visibleColumns(user, def);
    // One snapshot: every number in a report comes from the same moment.
    const rows = await this.prisma.$transaction((tx) => def.run(this.context(tx, user, f)), { isolationLevel: 'RepeatableRead', timeout: 60_000 });
    const keep = new Set(columns.map((c) => c.key));
    const clean = rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => keep.has(k) || k.startsWith('_')))) as Row[];
    const totals: Record<string, string | number> = {};
    for (const c of columns.filter((c) => c.total)) {
      const sum = clean.filter((r) => !r._strong).reduce((s, r) => s.plus(new Prisma.Decimal((r[c.key] as string | number | null) ?? 0)), new Prisma.Decimal(0));
      totals[c.key] = c.type === 'money' ? sum.toFixed(2) : sum.toNumber();
    }
    return { key: def.key, ar: def.ar, en: def.en, group: def.group, filters: f, columns, chart: def.chart && keep.has(def.chart.y) ? def.chart : null, rows: clean, totals, generatedAt: new Date().toISOString() };
  }

  /** Excel / CSV export of exactly what the screen shows. */
  async export(user: AuthUser, key: string, f: ReportFilters, format: 'xlsx' | 'csv', locale: 'ar' | 'en') {
    const r = await this.run(user, key, f);
    const label = (c: Column) => (locale === 'en' ? c.en : c.ar);
    const cell = (c: Column, v: unknown) => {
      if (v === null || v === undefined || v === '') return null;
      if (c.type === 'money' || c.type === 'percent') return Number(v);
      if (c.type === 'int') return Number(v);
      if (c.type === 'datetime') return new Date(String(v)).toLocaleString(locale === 'en' ? 'en-GB' : 'ar-EG', { timeZone: 'Africa/Cairo' });
      const s = String(v);
      return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; // spreadsheet formula injection guard
    };
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet(r.ar.slice(0, 31), { views: [{ rightToLeft: locale === 'ar' }] });
    ws.addRow([locale === 'en' ? r.en : r.ar]).font = { bold: true, size: 14 };
    ws.addRow([`${f.from} → ${f.to}`]);
    ws.addRow([]);
    const header = ws.addRow(r.columns.map(label));
    header.font = { bold: true };
    for (const row of r.rows) ws.addRow(r.columns.map((c) => cell(c, row[c.key])));
    if (Object.keys(r.totals).length) {
      const t = ws.addRow(r.columns.map((c, n) => (c.key in r.totals ? Number(r.totals[c.key]) : n === 0 ? (locale === 'en' ? 'Total' : 'الإجمالي') : null)));
      t.font = { bold: true };
    }
    r.columns.forEach((c, n) => {
      const column = ws.getColumn(n + 1);
      column.width = Math.max(12, Math.min(40, label(c).length + 4));
      if (c.type === 'money') column.numFmt = '#,##0.00';
    });
    if (format === 'csv') {
      const csv = [r.columns.map(label), ...r.rows.map((row) => r.columns.map((c) => cell(c, row[c.key])))]
        .map((line) => line.map((v) => (v === null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v))).join(','))
        .join('\r\n');
      return { buffer: Buffer.from(`﻿${csv}`, 'utf8'), name: `${r.key}_${f.from}_${f.to}.csv`, type: 'text/csv; charset=utf-8' };
    }
    return { buffer: Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer), name: `${r.key}_${f.from}_${f.to}.xlsx`, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
  }

  /**
   * Dashboard (R05): each block only for users holding its permission. Sales figures come from the same
   * function as the daily sales report, so the dashboard and the reports always agree.
   */
  async dashboard(user: AuthUser, f: ReportFilters) {
    const span = Math.round((Date.parse(f.to) - Date.parse(f.from)) / 86_400_000) + 1;
    const prev: ReportFilters = { ...f, from: addDays(f.from, -span), to: addDays(f.from, -1) };
    return this.prisma.$transaction(
      async (tx) => {
        const ctx = this.context(tx, user, f);
        const out: Record<string, unknown> = { from: f.from, to: f.to, previous: { from: prev.from, to: prev.to } };
        const sumOf = (rows: Row[], k: string) => rows.reduce((s, r) => s.plus(new Prisma.Decimal((r[k] as string) ?? 0)), new Prisma.Decimal(0));
        if (has(user, 'reports.view')) {
          const [now, before] = [await dailySales(ctx), await dailySales(this.context(tx, user, prev))];
          const invoices = now.reduce((s, r) => s + Number(r.invoices), 0);
          const pick = (rows: Row[]) => ({
            netSales: sumOf(rows, 'netSales').toFixed(2),
            sales: sumOf(rows, 'net').toFixed(2),
            returns: sumOf(rows, 'returns').toFixed(2),
            discounts: sumOf(rows, 'discounts').toFixed(2),
            invoices: rows.reduce((s, r) => s + Number(r.invoices), 0),
            ...(ctx.canProfit ? { cost: sumOf(rows, 'cost').toFixed(2), profit: sumOf(rows, 'profit').toFixed(2) } : {}),
          });
          const cur = pick(now);
          out.sales = { ...cur, avgTicket: invoices ? sumOf(now, 'net').dividedBy(invoices).toFixed(2) : '0.00', previous: pick(before) };
          const byDay = new Map(now.map((r) => [r.date as string, r]));
          out.series = Array.from({ length: Math.min(span, 400) }, (_, n) => {
            const d = addDays(f.from, n);
            const r = byDay.get(d);
            return { date: d, netSales: (r?.netSales as string) ?? '0.00', invoices: Number(r?.invoices ?? 0), ...(ctx.canProfit ? { profit: (r?.profit as string) ?? '0.00' } : {}) };
          });
          const top = REPORTS.find((r) => r.key === 'sales.byProduct')!;
          out.topProducts = (await top.run({ ...ctx, f: { ...f, limit: 5 } })).map((r) => ({ name: r.name, qty: r.qty, netSales: r.netSales, link: r._link }));
          out.paymentMethods = await REPORTS.find((r) => r.key === 'sales.byPaymentMethod')!.run(ctx);
        }
        if (has(user, 'finance.accounts.manage')) {
          const accounts = await tx.financialAccount.findMany({ where: { status: 'ACTIVE', ...(user.isSuperAdmin ? {} : { OR: [{ branchId: null }, { branchId: { in: user.branches.map((b) => b.id) } }] }) }, select: { name: true, balance: true, type: true } });
          out.cash = { total: accounts.reduce((s, a) => s.plus(a.balance), new Prisma.Decimal(0)).toFixed(2), accounts: accounts.map((a) => ({ name: a.name, type: a.type, balance: a.balance.toFixed(2) })) };
        }
        if (has(user, 'finance.ledger.view') || has(user, 'finance.expenses.approve')) {
          const e = await tx.expense.aggregate({ where: { approval: 'APPROVED', expenseDate: { gte: new Date(`${f.from}T00:00:00Z`), lte: new Date(`${f.to}T00:00:00Z`) }, ...(f.branchId ? { branchId: f.branchId } : user.isSuperAdmin ? {} : { branchId: { in: user.branches.map((b) => b.id) } }) }, _sum: { amount: true } });
          out.expenses = { approved: (e._sum.amount ?? new Prisma.Decimal(0)).toFixed(2), pending: await tx.expense.count({ where: { approval: 'PENDING' } }) };
        }
        if (has(user, 'inventory.view')) {
          const low = await REPORTS.find((r) => r.key === 'inventory.lowStock')!.run(ctx);
          out.inventory = { lowStock: low.length, lowItems: low.slice(0, 5) };
          if (has(user, 'products.view_cost')) {
            const [v] = await tx.$queryRaw<{ v: Prisma.Decimal | null; units: bigint | null }[]>`
              SELECT SUM(b."onHand" * pv."avgCost") AS v, SUM(b."onHand")::bigint AS units FROM inventory_balances b
              JOIN storage_locations l ON l.id = b."locationId" AND l.condition = 'SELLABLE' JOIN product_variants pv ON pv.id = b."variantId"
              WHERE TRUE ${ctx.branch(Prisma.sql`l."branchId"`)}`;
            Object.assign(out.inventory as object, { value: (v?.v ?? new Prisma.Decimal(0)).toFixed(2), units: Number(v?.units ?? 0) });
          }
        }
        if (has(user, 'shipping.manage')) {
          const scope = f.branchId ? { branchId: f.branchId } : user.isSuperAdmin ? {} : { branchId: { in: user.branches.map((b) => b.id) } };
          const [open, withCarrier, cod] = await Promise.all([
            tx.shippingOrder.count({ where: { ...scope, status: { in: ['NEW', 'CONFIRMED', 'PREPARING', 'READY_TO_SHIP'] } } }),
            tx.shippingOrder.count({ where: { ...scope, status: { in: ['SHIPPED', 'OUT_FOR_DELIVERY'] } } }),
            tx.shippingOrder.aggregate({ where: { ...scope, collectionStatus: 'PENDING_WITH_CARRIER' }, _sum: { codDue: true } }),
          ]);
          out.shipping = { open, withCarrier, codPending: (cod._sum.codDue ?? new Prisma.Decimal(0)).toFixed(2) };
        }
        if (has(user, 'suppliers.manage')) out.payables = (await accountBalance(tx, ACCOUNTS.SUPPLIERS)).negated().toFixed(2);
        if (has(user, 'hr.payroll.manage')) out.salariesPayable = (await accountBalance(tx, ACCOUNTS.SALARIES_PAYABLE)).negated().toFixed(2);
        if (has(user, 'shifts.approve')) out.shiftsToApprove = await tx.shift.count({ where: { status: 'CLOSED', approvedAt: null } });
        return out;
      },
      { isolationLevel: 'RepeatableRead', timeout: 60_000 },
    );
  }
}

@Controller()
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  /** Signed-in users see the blocks their permissions allow. */
  @Get('dashboard')
  dashboard(@CurrentUser() user: AuthUser, @Query() q: unknown) {
    return this.reports.dashboard(user, parse(filtersSchema, q));
  }

  @Get('reports')
  @RequirePermission('reports.view')
  catalog(@CurrentUser() user: AuthUser) {
    return this.reports.catalog(user);
  }

  @Get('reports/:key')
  @RequirePermission('reports.view')
  async run(@CurrentUser() user: AuthUser, @Param('key') key: string, @Query() q: Record<string, unknown>, @Res({ passthrough: true }) res: Response) {
    const format = parse(z.enum(['json', 'xlsx', 'csv']).default('json'), q.format);
    const f = parse(filtersSchema, q);
    if (format === 'json') return this.reports.run(user, key, f);
    if (!has(user, 'data.export')) throw new AppError('FORBIDDEN', 'التصدير يحتاج صلاحية تصدير البيانات', HttpStatus.FORBIDDEN);
    const file = await this.reports.export(user, key, f, format, q.locale === 'en' ? 'en' : 'ar');
    res.setHeader('Content-Type', file.type);
    res.setHeader('Content-Disposition', `attachment; filename="${file.name}"`);
    res.send(file.buffer);
  }
}
