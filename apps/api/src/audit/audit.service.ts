import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export interface AuditContext {
  userId?: string | null;
  employeeId?: string | null;
  deviceId?: string | null;
  branchId?: string | null;
  ip?: string | null;
}

export interface AuditEntry {
  action: string;
  entityType: string;
  entityId?: string | null;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
}

type Tx = Prisma.TransactionClient;

// Arbitrary constant: serialises audit inserts so the hash chain has no forks.
const AUDIT_LOCK_KEY = 7_340_001;

const SENSITIVE = new Set(['passwordHash', 'password', 'tokenHash', 'keyHash', 'newPassword', 'currentPassword']);

/** Removes secrets and makes values JSON-safe (Decimal/Date/BigInt). */
export function sanitize(value: unknown): Prisma.InputJsonValue | undefined {
  if (value === undefined) return undefined;
  return JSON.parse(
    JSON.stringify(value, (key, v) => {
      if (SENSITIVE.has(key)) return '[redacted]';
      if (typeof v === 'bigint') return v.toString();
      return v;
    }),
  ) as Prisma.InputJsonValue;
}

/** Key-order independent JSON (jsonb does not preserve key order, the hash must not depend on it). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(',')}}`;
}

export function computeHash(prevHash: string | null, row: Record<string, unknown>): string {
  return createHash('sha256')
    .update(prevHash ?? 'GENESIS')
    .update(canonicalJson(row))
    .digest('hex');
}

/**
 * Append-only audit log with a SHA-256 hash chain (R29). The table itself rejects UPDATE/DELETE (constraints.sql).
 * Always pass the business transaction so the audit row commits or rolls back with the change it describes.
 */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async record(tx: Tx, ctx: AuditContext, entry: AuditEntry): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${AUDIT_LOCK_KEY})`;
    const last = await tx.auditLog.findFirst({ orderBy: { id: 'desc' }, select: { hash: true } });
    const occurredAt = new Date();
    const row = {
      occurredAt: occurredAt.toISOString(),
      userId: ctx.userId ?? null,
      employeeId: ctx.employeeId ?? null,
      deviceId: ctx.deviceId ?? null,
      branchId: ctx.branchId ?? null,
      ip: ctx.ip ?? null,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId ?? null,
      before: sanitize(entry.before) ?? null,
      after: sanitize(entry.after) ?? null,
      reason: entry.reason ?? null,
    };
    const prevHash = last?.hash ?? null;
    await tx.auditLog.create({
      data: {
        ...row,
        occurredAt,
        before: row.before ?? Prisma.JsonNull,
        after: row.after ?? Prisma.JsonNull,
        prevHash,
        hash: computeHash(prevHash, row),
      },
    });
  }

  /** Convenience for actions that have no other writes. */
  async recordStandalone(ctx: AuditContext, entry: AuditEntry) {
    await this.prisma.$transaction((tx) => this.record(tx, ctx, entry));
  }

  /** Recomputes the chain; returns the first broken row id, or null when intact. */
  async verifyChain(): Promise<{ checked: number; brokenAtId: string | null }> {
    let prevHash: string | null = null;
    let checked = 0;
    let cursor: bigint | undefined;
    for (;;) {
      const rows: Awaited<ReturnType<typeof this.prisma.auditLog.findMany>> = await this.prisma.auditLog.findMany({
        where: cursor ? { id: { gt: cursor } } : undefined,
        orderBy: { id: 'asc' },
        take: 1000,
      });
      if (rows.length === 0) break;
      for (const r of rows) {
        const row = {
          occurredAt: r.occurredAt.toISOString(),
          userId: r.userId,
          employeeId: r.employeeId,
          deviceId: r.deviceId,
          branchId: r.branchId,
          ip: r.ip,
          action: r.action,
          entityType: r.entityType,
          entityId: r.entityId,
          before: r.before,
          after: r.after,
          reason: r.reason,
        };
        if (r.prevHash !== prevHash || computeHash(prevHash, row) !== r.hash) {
          return { checked, brokenAtId: r.id.toString() };
        }
        prevHash = r.hash;
        checked++;
      }
      cursor = rows[rows.length - 1]!.id;
    }
    return { checked, brokenAtId: null };
  }
}
