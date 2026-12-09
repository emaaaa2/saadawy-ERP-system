import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Injectable, Param, Patch, Post, Put, Query, Req, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { AttendanceStatus, Prisma } from '@prisma/client';
import { normalizeEgyptPhone } from '@saadawy/shared';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { AuditContext, AuditService } from '../audit/audit.service';
import { assertBranchAccess } from '../auth/auth.guard';
import { AppRequest, AuthUser } from '../auth/auth.types';
import { auditCtx, CurrentUser, RequirePermission } from '../auth/decorators';
import { AppError } from '../common/errors';
import { nextSequence } from '../common/sequences';
import { conflict, notFound, parse, uuid } from '../common/validation';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';

type Tx = Prisma.TransactionClient;

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null));
const decimalText = (max: number, message: string) =>
  z
    .union([z.string(), z.number()])
    .transform((v) => String(v).trim())
    .refine((v) => /^\d+(\.\d{1,2})?$/.test(v) && Number(v) <= max, message);
const optionalDecimal = (max: number, message: string) =>
  z
    .union([z.string(), z.number(), z.null()])
    .optional()
    .transform((v) => (v === null || v === undefined || String(v).trim() === '' ? null : String(v).trim()))
    .refine((v) => v === null || (/^\d+(\.\d{1,2})?$/.test(v) && Number(v) <= max), message);

export const employeeSchema = z.object({
  name: z.string().trim().min(2, 'اكتب اسم الموظف').max(120),
  phone: optionalText(30),
  address: optionalText(300),
  jobTitle: optionalText(80),
  branchId: z.string().uuid('اختر الفرع'),
  hireDate: z.coerce.date({ message: 'اختر تاريخ التعيين' }),
  baseSalary: decimalText(10_000_000, 'اكتب الراتب الأساسي'),
  dailyHours: optionalDecimal(24, 'ساعات العمل من 1 إلى 24'),
  monthlyLeaveDays: z.coerce.number().int().min(0).max(31).optional().nullable(),
  annualLeaveDays: z.coerce.number().int().min(0).max(60).optional().nullable(),
  commissionPercent: optionalDecimal(100, 'النسبة من 0 إلى 100'),
  status: z.enum(['ACTIVE', 'ON_LEAVE', 'SUSPENDED', 'TERMINATED']).default('ACTIVE'),
  notes: optionalText(1000),
});

export const listEmployeesSchema = z.object({
  q: z.string().trim().max(60).optional(),
  branchId: z.string().uuid().optional(),
  status: z.enum(['ACTIVE', 'ON_LEAVE', 'SUSPENDED', 'TERMINATED', 'CURRENT']).optional(),
});

const time = z
  .string()
  .regex(/^([01]?\d|2[0-3]):[0-5]\d$/, 'الوقت بصيغة 09:30')
  .optional()
  .nullable()
  .or(z.literal('').transform(() => null));
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'التاريخ بصيغة YYYY-MM-DD');

export const attendanceSchema = z.object({
  employeeId: z.string().uuid(),
  workDate: date,
  status: z.enum(['PRESENT', 'ABSENT', 'LEAVE', 'HOLIDAY', 'ANNUAL_LEAVE']).default('PRESENT'),
  checkIn: time,
  checkOut: time,
  /** Left empty, late / overtime minutes are worked out from the times and the settings. */
  lateMinutes: z.coerce.number().int().min(0).max(1440).optional().nullable(),
  overtimeMinutes: z.coerce.number().int().min(0).max(1440).optional().nullable(),
  note: optionalText(300),
});
type AttendanceInput = z.infer<typeof attendanceSchema>;

export const attendanceQuerySchema = z.union([
  z.object({ date, branchId: z.string().uuid() }),
  z.object({ employeeId: z.string().uuid(), month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }),
]);

const TZ = 'Africa/Cairo';
/** "2026-12-04" + "09:30" in Cairo time → the instant (handles daylight saving). */
export function cairoInstant(day: string, hhmm: string) {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const [hh, mm] = hhmm.split(':').map(Number) as [number, number];
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(guess)).map((p) => [p.type, p.value]));
  const asZone = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
  return new Date(guess - (asZone - guess));
}
export function cairoClock(at: Date | null) {
  return at ? new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at) : null;
}
const minutesOf = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  return h * 60 + m;
};

const IMPORT_COLUMNS: { key: 'code' | 'workDate' | 'status' | 'checkIn' | 'checkOut' | 'lateMinutes' | 'overtimeMinutes' | 'note'; names: string[] }[] = [
  { key: 'code', names: ['كود الموظف', 'الكود', 'code', 'employee code'] },
  { key: 'workDate', names: ['التاريخ', 'date', 'work date'] },
  { key: 'status', names: ['الحالة', 'status'] },
  { key: 'checkIn', names: ['الحضور', 'وقت الحضور', 'check in', 'checkin', 'in'] },
  { key: 'checkOut', names: ['الانصراف', 'وقت الانصراف', 'check out', 'checkout', 'out'] },
  { key: 'lateMinutes', names: ['دقائق التأخير', 'التأخير', 'late minutes', 'late'] },
  { key: 'overtimeMinutes', names: ['دقائق الإضافي', 'الإضافي', 'overtime minutes', 'overtime'] },
  { key: 'note', names: ['ملاحظة', 'ملاحظات', 'note', 'notes'] },
];
const STATUS_WORDS: Record<string, AttendanceStatus> = {
  present: 'PRESENT', حاضر: 'PRESENT', حضور: 'PRESENT',
  absent: 'ABSENT', غائب: 'ABSENT', غياب: 'ABSENT',
  leave: 'LEAVE', إجازة: 'LEAVE', اجازة: 'LEAVE',
  holiday: 'HOLIDAY', عطلة: 'HOLIDAY', 'إجازة رسمية': 'HOLIDAY',
  'annual leave': 'ANNUAL_LEAVE', annual: 'ANNUAL_LEAVE', 'إجازة سنوية': 'ANNUAL_LEAVE', 'اجازة سنوية': 'ANNUAL_LEAVE', سنوية: 'ANNUAL_LEAVE',
};
const MAX_IMPORT_ROWS = 5000;

/**
 * Yearly paid-leave balance. Entitlement = the employee's own days or the settings default; in the year the employee
 * was hired it is prorated by the months left (hired in July → 6/12). Unused days do not carry over to the next year.
 */
export async function leaveBalance(
  db: Pick<Tx, 'attendance'>,
  e: { id: string; hireDate: Date; annualLeaveDays: number | null },
  year: number,
  defaultDays: number,
  excludeDate?: Date,
) {
  const full = e.annualLeaveDays ?? defaultDays;
  const hiredYear = e.hireDate.getUTCFullYear();
  const months = hiredYear > year ? 0 : hiredYear < year ? 12 : 12 - e.hireDate.getUTCMonth();
  const entitlement = Math.floor((full * months) / 12);
  const taken = await db.attendance.count({
    where: {
      employeeId: e.id,
      status: 'ANNUAL_LEAVE',
      workDate: { gte: new Date(Date.UTC(year, 0, 1)), lte: new Date(Date.UTC(year, 11, 31)), ...(excludeDate ? { not: excludeDate } : {}) },
    },
  });
  return { entitlement, taken, remaining: entitlement - taken };
}

/** Cell → text; Excel dates become YYYY-MM-DD, Excel times (on 1899-12-30) become HH:mm. */
function cellText(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.getUTCFullYear() <= 1900 ? v.toISOString().slice(11, 16) : v.toISOString().slice(0, 10);
  if (typeof v === 'number') return String(v);
  if (typeof v === 'object') {
    if ('result' in v && v.result !== undefined) return cellText(v.result as ExcelJS.CellValue);
    if ('text' in v) return String(v.text);
    if ('richText' in v) return v.richText.map((r) => r.text).join('');
    return '';
  }
  return String(v).trim();
}
function normalizeDate(s: string) {
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (iso) return `${iso[1]}-${iso[2]!.padStart(2, '0')}-${iso[3]!.padStart(2, '0')}`;
  const dmy = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s); // Egypt writes day first
  if (dmy) return `${dmy[3]}-${dmy[2]!.padStart(2, '0')}-${dmy[1]!.padStart(2, '0')}`;
  return s;
}

@Injectable()
export class EmployeesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
  ) {}

  /** Salaries are visible only to payroll staff. */
  private view<T extends { baseSalary: Prisma.Decimal; commissionPercent: Prisma.Decimal | null; dailyHours: Prisma.Decimal | null }>(user: AuthUser, e: T) {
    const pay = user.permissions.has('hr.payroll.manage');
    return {
      ...e,
      baseSalary: pay ? e.baseSalary.toFixed(2) : null,
      commissionPercent: e.commissionPercent?.toString() ?? null,
      dailyHours: e.dailyHours?.toString() ?? null,
    };
  }

  private branchScope(user: AuthUser): Prisma.EmployeeWhereInput {
    return user.isSuperAdmin ? {} : { branchId: { in: user.branches.map((b) => b.id) } };
  }

  async list(user: AuthUser, f: z.infer<typeof listEmployeesSchema>) {
    const q = f.q?.trim();
    const phone = q ? normalizeEgyptPhone(q) : null;
    const rows = await this.prisma.employee.findMany({
      where: {
        ...this.branchScope(user),
        ...(f.branchId ? { branchId: f.branchId } : {}),
        ...(f.status === 'CURRENT' ? { status: { not: 'TERMINATED' } } : f.status ? { status: f.status } : {}),
        ...(q ? { OR: [{ name: { contains: q, mode: 'insensitive' } }, { jobTitle: { contains: q, mode: 'insensitive' } }, ...(phone ? [{ phone }] : []), ...(/^\d{1,9}$/.test(q) ? [{ code: Number(q) }] : [])] } : {}),
      },
      orderBy: { code: 'asc' },
      include: { branch: { select: { code: true, nameAr: true } }, user: { select: { id: true, username: true } } },
    });
    return rows.map((e) => this.view(user, e));
  }

  async get(user: AuthUser, id: string) {
    const e = await this.prisma.employee.findUnique({ where: { id }, include: { branch: { select: { code: true, nameAr: true } }, user: { select: { id: true, username: true, displayName: true } } } });
    if (!e) throw notFound('الموظف');
    assertBranchAccess(user, e.branchId);
    return this.view(user, e);
  }

  private data(input: z.infer<typeof employeeSchema>) {
    let phone: string | null = null;
    if (input.phone) {
      phone = normalizeEgyptPhone(input.phone);
      if (!phone) throw new AppError('VALIDATION_FAILED', 'رقم الهاتف غير صحيح', HttpStatus.UNPROCESSABLE_ENTITY, { fields: { phone: 'رقم الهاتف غير صحيح' } });
    }
    return {
      name: input.name,
      phone,
      address: input.address,
      jobTitle: input.jobTitle,
      branchId: input.branchId,
      hireDate: input.hireDate,
      baseSalary: new Prisma.Decimal(input.baseSalary),
      dailyHours: input.dailyHours ? new Prisma.Decimal(input.dailyHours) : null,
      monthlyLeaveDays: input.monthlyLeaveDays ?? null,
      annualLeaveDays: input.annualLeaveDays ?? null,
      commissionPercent: input.commissionPercent ? new Prisma.Decimal(input.commissionPercent) : null,
      status: input.status,
      notes: input.notes,
    };
  }

  async create(user: AuthUser, ctx: AuditContext, input: z.infer<typeof employeeSchema>) {
    if (!user.permissions.has('hr.payroll.manage') && Number(input.baseSalary) > 0) throw new AppError('FORBIDDEN', 'تحديد الراتب يحتاج صلاحية إدارة المرتبات', HttpStatus.FORBIDDEN);
    assertBranchAccess(user, input.branchId);
    const data = this.data(input);
    const e = await this.prisma.$transaction(async (tx) => {
      const code = Number((await nextSequence(tx, 'EMPLOYEE', { padding: 0, start: 1 })).value);
      const e = await tx.employee.create({ data: { ...data, code } });
      await this.audit.record(tx, { ...ctx, branchId: input.branchId }, { action: 'employee.create', entityType: 'Employee', entityId: e.id, after: { code, ...input } });
      return e;
    });
    return this.get(user, e.id);
  }

  async update(user: AuthUser, ctx: AuditContext, id: string, input: z.infer<typeof employeeSchema>) {
    const before = await this.prisma.employee.findUnique({ where: { id } });
    if (!before) throw notFound('الموظف');
    assertBranchAccess(user, before.branchId);
    assertBranchAccess(user, input.branchId);
    const data = this.data(input);
    if (!user.permissions.has('hr.payroll.manage')) {
      // Without payroll rights the pay terms stay as they are.
      const pay = { baseSalary: before.baseSalary, dailyHours: before.dailyHours, monthlyLeaveDays: before.monthlyLeaveDays, annualLeaveDays: before.annualLeaveDays, commissionPercent: before.commissionPercent };
      Object.assign(data, pay);
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.employee.update({ where: { id }, data });
      await this.audit.record(tx, { ...ctx, branchId: input.branchId }, { action: 'employee.update', entityType: 'Employee', entityId: id, before, after: data });
    });
    return this.get(user, id);
  }

  /** Annual leave for one year: entitlement (prorated in the hiring year), days taken, days left. */
  async leave(user: AuthUser, id: string, year: number) {
    const e = await this.prisma.employee.findUnique({ where: { id } });
    if (!e) throw notFound('الموظف');
    assertBranchAccess(user, e.branchId);
    const rules = await this.settings.get('payroll.rules');
    return { year, ...(await leaveBalance(this.prisma, e, year, rules.annualLeaveDays)) };
  }

  // ── attendance ──

  /** A month is closed for an employee once their branch's payroll for it is approved. */
  private async assertMonthOpen(tx: Tx, branchId: string, workDate: string) {
    const run = await tx.payrollRun.findUnique({ where: { month_branchId: { month: workDate.slice(0, 7), branchId } } });
    if (run && run.status !== 'DRAFT') throw conflict('PAYROLL_CLOSED', `مرتبات شهر ${run.month} معتمدة، لا يمكن تعديل الحضور`);
  }

  private async resolve(input: AttendanceInput) {
    const rules = await this.settings.get('payroll.rules');
    const present = input.status === 'PRESENT';
    const checkIn = present && input.checkIn ? cairoInstant(input.workDate, input.checkIn) : null;
    let checkOut = present && input.checkOut ? cairoInstant(input.workDate, input.checkOut) : null;
    if (checkIn && checkOut && checkOut < checkIn) checkOut = new Date(checkOut.getTime() + 86_400_000); // night shift past midnight
    return { checkIn, checkOut, rules };
  }

  private async upsertInTx(tx: Tx, user: AuthUser, input: AttendanceInput, source: 'MANUAL' | 'IMPORT') {
    const e = await tx.employee.findUnique({ where: { id: input.employeeId } });
    if (!e) throw notFound('الموظف');
    assertBranchAccess(user, e.branchId);
    await this.assertMonthOpen(tx, e.branchId, input.workDate);
    const { checkIn, checkOut, rules } = await this.resolve(input);
    const present = input.status === 'PRESENT';
    const hours = Number(e.dailyHours ?? rules.dailyHours);
    const late = !present ? 0 : input.lateMinutes ?? (input.checkIn ? Math.max(0, minutesOf(input.checkIn) - minutesOf(rules.workStart)) : 0);
    const worked = checkIn && checkOut ? Math.round((checkOut.getTime() - checkIn.getTime()) / 60000) : null;
    const overtime = !present ? 0 : input.overtimeMinutes ?? (worked !== null ? Math.max(0, worked - Math.round(hours * 60)) : 0);
    const data = { status: input.status, checkIn, checkOut, lateMinutes: late, overtimeMinutes: overtime, note: input.note, source };
    const workDate = new Date(`${input.workDate}T00:00:00Z`);
    if (input.status === 'ANNUAL_LEAVE') {
      // Paid leave comes out of the yearly balance; the day being saved is not counted twice.
      const year = Number(input.workDate.slice(0, 4));
      const b = await leaveBalance(tx, e, year, rules.annualLeaveDays, workDate);
      if (b.remaining < 1) {
        throw new AppError('LEAVE_BALANCE', `رصيد الإجازة السنوية لـ ${e.name} في ${year} خلص (المستحق ${b.entitlement} يوم، اتاخد ${b.taken})`, HttpStatus.CONFLICT, { ...b, employeeId: e.id });
      }
    }
    return tx.attendance.upsert({ where: { employeeId_workDate: { employeeId: e.id, workDate } }, create: { employeeId: e.id, workDate, ...data }, update: data });
  }

  private attendanceView(a: { checkIn: Date | null; checkOut: Date | null; workDate: Date }) {
    return { ...a, workDate: a.workDate.toISOString().slice(0, 10), checkIn: cairoClock(a.checkIn), checkOut: cairoClock(a.checkOut) };
  }

  async upsertAttendance(user: AuthUser, ctx: AuditContext, input: AttendanceInput) {
    const a = await this.prisma.$transaction(async (tx) => {
      const a = await this.upsertInTx(tx, user, input, 'MANUAL');
      await this.audit.record(tx, ctx, { action: 'attendance.save', entityType: 'Attendance', entityId: a.id, after: input });
      return a;
    });
    return this.attendanceView(a);
  }

  async deleteAttendance(user: AuthUser, ctx: AuditContext, id: string) {
    await this.prisma.$transaction(async (tx) => {
      const a = await tx.attendance.findUnique({ where: { id }, include: { employee: true } });
      if (!a) throw notFound('سجل الحضور');
      assertBranchAccess(user, a.employee.branchId);
      await this.assertMonthOpen(tx, a.employee.branchId, a.workDate.toISOString().slice(0, 10));
      await tx.attendance.delete({ where: { id } });
      await this.audit.record(tx, ctx, { action: 'attendance.delete', entityType: 'Attendance', entityId: id, before: this.attendanceView(a) });
    });
  }

  /** Either one day for a whole branch (every current employee, recorded or not) or one employee's month. */
  async attendance(user: AuthUser, q: z.infer<typeof attendanceQuerySchema>) {
    if ('date' in q) {
      assertBranchAccess(user, q.branchId);
      const workDate = new Date(`${q.date}T00:00:00Z`);
      const employees = await this.prisma.employee.findMany({
        where: { branchId: q.branchId, OR: [{ status: { not: 'TERMINATED' } }, { attendance: { some: { workDate } } }], hireDate: { lte: workDate } },
        orderBy: { code: 'asc' },
        include: { attendance: { where: { workDate } } },
      });
      const run = await this.prisma.payrollRun.findUnique({ where: { month_branchId: { month: q.date.slice(0, 7), branchId: q.branchId } } });
      return {
        date: q.date,
        closed: !!run && run.status !== 'DRAFT',
        rows: employees.map(({ attendance, ...e }) => ({ employee: { id: e.id, code: e.code, name: e.name, jobTitle: e.jobTitle, status: e.status }, record: attendance[0] ? this.attendanceView(attendance[0]) : null })),
      };
    }
    const e = await this.prisma.employee.findUnique({ where: { id: q.employeeId } });
    if (!e) throw notFound('الموظف');
    assertBranchAccess(user, e.branchId);
    const [y, m] = q.month.split('-').map(Number) as [number, number];
    const rows = await this.prisma.attendance.findMany({ where: { employeeId: e.id, workDate: { gte: new Date(Date.UTC(y, m - 1, 1)), lte: new Date(Date.UTC(y, m, 0)) } }, orderBy: { workDate: 'asc' } });
    const records = rows.map((r) => this.attendanceView(r));
    const count = (s: AttendanceStatus) => rows.filter((r) => r.status === s).length;
    return {
      month: q.month,
      records,
      summary: { present: count('PRESENT'), absent: count('ABSENT'), leave: count('LEAVE'), holiday: count('HOLIDAY'), annualLeave: count('ANNUAL_LEAVE'), lateMinutes: rows.reduce((s, r) => s + r.lateMinutes, 0), overtimeMinutes: rows.reduce((s, r) => s + r.overtimeMinutes, 0) },
    };
  }

  /**
   * Attendance import from Excel / CSV (a fingerprint device export or a hand-filled sheet). The whole file is
   * checked first; with errors nothing is saved. Existing days are overwritten (re-importing a sheet is safe).
   */
  async importAttendance(user: AuthUser, ctx: AuditContext, file: { buffer: Buffer; originalname: string } | undefined, commit: boolean) {
    if (!file) throw new AppError('VALIDATION_FAILED', 'اختر ملفًا', HttpStatus.UNPROCESSABLE_ENTITY);
    if (!/\.(xlsx|csv)$/i.test(file.originalname)) throw new AppError('INVALID_FILE', 'الملف يجب أن يكون xlsx أو csv', HttpStatus.UNPROCESSABLE_ENTITY);
    const wb = new ExcelJS.Workbook();
    try {
      if (/\.csv$/i.test(file.originalname)) {
        const { Readable } = await import('node:stream');
        // Keep every CSV cell as typed text: the auto date parser reads 06/11 the American way and shifts days by the time zone.
        await wb.csv.read(Readable.from([file.buffer.toString('utf8').replace(/^﻿/, '')]), { map: (value: string) => value } as never);
      } else await wb.xlsx.load(file.buffer as unknown as ArrayBuffer);
    } catch {
      throw new AppError('INVALID_FILE', 'تعذر قراءة الملف، استخدم Excel (xlsx) أو CSV', HttpStatus.UNPROCESSABLE_ENTITY);
    }
    const ws = wb.worksheets[0];
    if (!ws) throw new AppError('INVALID_FILE', 'الملف فارغ', HttpStatus.UNPROCESSABLE_ENTITY);
    const header = new Map<number, (typeof IMPORT_COLUMNS)[number]['key']>();
    ws.getRow(1).eachCell((cell, col) => {
      const h = cellText(cell.value).toLowerCase().trim();
      const c = IMPORT_COLUMNS.find((c) => c.names.includes(h));
      if (c) header.set(col, c.key);
    });
    const keys = [...header.values()];
    if (!keys.includes('code') || !keys.includes('workDate')) throw new AppError('INVALID_FILE', 'الصف الأول لازم يحتوي على عمودي "كود الموظف" و"التاريخ"', HttpStatus.UNPROCESSABLE_ENTITY);

    const raw: { row: number; values: Record<string, string> }[] = [];
    ws.eachRow((r, n) => {
      if (n === 1) return;
      const values: Record<string, string> = {};
      header.forEach((key, col) => {
        const t = cellText(r.getCell(col).value);
        if (t) values[key] = t;
      });
      if (Object.keys(values).length) raw.push({ row: n, values });
    });
    if (raw.length > MAX_IMPORT_ROWS) throw new AppError('TOO_MANY_ROWS', `الحد الأقصى ${MAX_IMPORT_ROWS} صف`, HttpStatus.UNPROCESSABLE_ENTITY);

    const employees = new Map((await this.prisma.employee.findMany({ where: this.branchScope(user) })).map((e) => [e.code, e]));
    const issues: { row: number; message: string }[] = [];
    const inputs: (AttendanceInput & { row: number })[] = [];
    const seen = new Set<string>();
    for (const { row, values } of raw) {
      const e = employees.get(Number(values.code));
      if (!e) {
        issues.push({ row, message: `كود الموظف ${values.code ?? ''} غير موجود` });
        continue;
      }
      const statusWord = values.status?.toLowerCase().trim();
      const status = statusWord ? STATUS_WORDS[statusWord] ?? (statusWord.toUpperCase() as AttendanceStatus) : values.checkIn ? 'PRESENT' : undefined;
      const parsed = attendanceSchema.safeParse({ employeeId: e.id, workDate: normalizeDate(values.workDate ?? ''), status, checkIn: values.checkIn, checkOut: values.checkOut, lateMinutes: values.lateMinutes, overtimeMinutes: values.overtimeMinutes, note: values.note });
      if (!parsed.success) {
        issues.push({ row, message: parsed.error.issues.map((i) => i.message).join('، ') });
        continue;
      }
      const k = `${e.id}:${parsed.data.workDate}`;
      if (seen.has(k)) {
        issues.push({ row, message: `يوم ${parsed.data.workDate} مكرر للموظف ${e.name}` });
        continue;
      }
      seen.add(k);
      inputs.push({ ...parsed.data, row });
    }
    // Days already locked by an approved payroll.
    const closed = await this.prisma.payrollRun.findMany({ where: { status: { not: 'DRAFT' }, month: { in: [...new Set(inputs.map((i) => i.workDate.slice(0, 7)))] } } });
    const closedKey = new Set(closed.map((r) => `${r.branchId}:${r.month}`));
    const byId = new Map([...employees.values()].map((e) => [e.id, e]));
    inputs.forEach((i) => {
      const e = byId.get(i.employeeId)!;
      if (closedKey.has(`${e.branchId}:${i.workDate.slice(0, 7)}`)) issues.push({ row: i.row, message: `مرتبات شهر ${i.workDate.slice(0, 7)} معتمدة (${e.name})` });
    });

    const summary = { rows: raw.length, valid: inputs.length, issues: issues.sort((a, b) => a.row - b.row) };
    if (!commit || issues.length) return { ...summary, saved: 0 };
    await this.prisma.$transaction(
      async (tx) => {
        for (const i of inputs) await this.upsertInTx(tx, user, i, 'IMPORT');
        await this.audit.record(tx, ctx, { action: 'attendance.import', entityType: 'Attendance', entityId: 'import', after: { file: file.originalname, rows: inputs.length } });
      },
      { timeout: 120_000 },
    );
    return { ...summary, saved: inputs.length };
  }
}

@Controller()
export class EmployeesController {
  constructor(private readonly employees: EmployeesService) {}

  @Get('employees')
  @RequirePermission('hr.employees.manage')
  list(@CurrentUser() user: AuthUser, @Query() q: unknown) {
    return this.employees.list(user, parse(listEmployeesSchema, q));
  }

  @Get('employees/:id')
  @RequirePermission('hr.employees.manage')
  get(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.employees.get(user, parse(uuid, id));
  }

  @Post('employees')
  @RequirePermission('hr.employees.manage')
  create(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.employees.create(user, auditCtx(req), parse(employeeSchema, body));
  }

  @Patch('employees/:id')
  @RequirePermission('hr.employees.manage')
  update(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.employees.update(user, auditCtx(req), parse(uuid, id), parse(employeeSchema, body));
  }

  @Get('employees/:id/leave')
  @RequirePermission('hr.employees.manage')
  leave(@CurrentUser() user: AuthUser, @Param('id') id: string, @Query('year') year?: string) {
    const y = parse(z.coerce.number().int().min(2000).max(2100).optional(), year) ?? Number(new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' }).slice(0, 4));
    return this.employees.leave(user, parse(uuid, id), y);
  }

  @Get('attendance')
  @RequirePermission('hr.employees.manage')
  attendance(@CurrentUser() user: AuthUser, @Query() q: unknown) {
    return this.employees.attendance(user, parse(attendanceQuerySchema, q));
  }

  @Put('attendance')
  @RequirePermission('hr.employees.manage')
  save(@CurrentUser() user: AuthUser, @Body() body: unknown, @Req() req: AppRequest) {
    return this.employees.upsertAttendance(user, auditCtx(req), parse(attendanceSchema, body));
  }

  @Delete('attendance/:id')
  @RequirePermission('hr.employees.manage')
  remove(@CurrentUser() user: AuthUser, @Param('id') id: string, @Req() req: AppRequest) {
    return this.employees.deleteAttendance(user, auditCtx(req), parse(uuid, id)).then(() => ({ ok: true }));
  }

  /** ?commit=1 saves; without it the file is only checked. */
  @Post('attendance/import')
  @HttpCode(200)
  @RequirePermission('hr.employees.manage')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024, files: 1 } }))
  import(@CurrentUser() user: AuthUser, @UploadedFile() file: { buffer: Buffer; originalname: string } | undefined, @Query('commit') commit: string | undefined, @Req() req: AppRequest) {
    return this.employees.importAttendance(user, auditCtx(req), file, commit === '1' || commit === 'true');
  }
}
