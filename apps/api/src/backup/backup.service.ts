import { Body, Controller, Get, HttpCode, HttpStatus, Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown, Param, Post, Put, Query, Req, Res, StreamableFile } from '@nestjs/common';
import { BackupLog, Prisma, PrismaClient } from '@prisma/client';
import type { Response } from 'express';
import { createReadStream, existsSync, promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import type { AppRequest } from '../auth/auth.types';
import { auditCtx, RequirePermission } from '../auth/decorators';
import { verifyPassword } from '../auth/password';
import { AppError } from '../common/errors';
import { maintenance } from '../common/system';
import { notFound, parse, uuid } from '../common/validation';
import { env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService, type SettingValue } from '../settings/settings.service';
import { ArchiveIntegrityError, openDatabaseArchive, sealDatabaseArchive, sha256File } from './archive';
import { type CloudStore, S3Store } from './cloud';
import { findTool, parseDbUrl, runTool, withDatabase } from './pg-tools';
import { pickToPrune } from './retention';
import { type FileRef, Vault } from './vault';

type Policy = SettingValue<'backup.policy'>;
type Kind = 'AUTO' | 'MANUAL' | 'PRE_RESTORE';

export interface Manifest {
  format: 1;
  app: 'saadawy-erp';
  name: string;
  kind: Kind;
  createdAt: string;
  database: { name: string; serverVersion: string; latestMigration: string | null; migrations: number };
  tables: Record<string, number>;
  totals: { rows: number; journalDebit: string; journalCredit: string };
  files: { count: number; bytes: number; list: FileRef[] };
}

export interface Copy {
  target: 'SECONDARY' | 'CLOUD';
  ok: boolean;
  at: string;
  error?: string;
  sizeBytes?: number;
}

export interface VerifyResult {
  ok: boolean;
  at: string;
  durationMs: number;
  tables: number;
  rows: number;
  mismatches: string[];
  filesChecked: number;
  filesMissing: number;
  copies: { target: string; ok: boolean; error?: string }[];
  error?: string;
}

const RESTORE_WORDS = ['استعادة', 'RESTORE'];

const stamp = (d: Date) => {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(d);
  const g = (t: string) => p.find((x) => x.type === t)!.value;
  return `${g('year')}${g('month')}${g('day')}-${g('hour')}${g('minute')}${g('second')}`;
};
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500);

/**
 * Backups (R28). One archive = a consistent pg_dump of the whole database plus a sealed manifest (row counts per
 * table, journal totals, migration, list of stored files), encrypted with AES-256-GCM. Each archive is copied to the
 * second device (NAS) and, at most once per `cloudEveryHours`, to the cloud. A restore test rebuilds the archive in a
 * scratch database and compares every count with the manifest. Only one backup job runs at a time.
 */
@Injectable()
export class BackupService {
  private readonly log = new Logger('Backup');
  private cloud: CloudStore | null;
  private busy: string | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
  ) {
    const e = env();
    this.cloud =
      e.BACKUP_CLOUD_ENDPOINT && e.BACKUP_CLOUD_BUCKET && e.BACKUP_CLOUD_ACCESS_KEY && e.BACKUP_CLOUD_SECRET_KEY
        ? new S3Store(e.BACKUP_CLOUD_ENDPOINT, e.BACKUP_CLOUD_BUCKET, e.BACKUP_CLOUD_REGION, e.BACKUP_CLOUD_ACCESS_KEY, e.BACKUP_CLOUD_SECRET_KEY)
        : null;
  }

  /** Tests and demos plug in a folder as the cloud. */
  setCloud(c: CloudStore | null) {
    this.cloud = c;
  }

  private get dir() {
    return resolve(env().BACKUP_DIR);
  }
  private get secondaryDir() {
    return env().BACKUP_SECONDARY_DIR ? resolve(env().BACKUP_SECONDARY_DIR!) : null;
  }
  private get key() {
    const k = env().BACKUP_ENCRYPTION_KEY;
    if (!k) throw new AppError('BACKUP_NOT_CONFIGURED', 'النسخ الاحتياطي مش مُعد: لازم مفتاح التشفير BACKUP_ENCRYPTION_KEY في ملف .env على الجهاز الرئيسي', HttpStatus.CONFLICT);
    return k;
  }
  private vault() {
    return new Vault(join(this.dir, 'files'), this.key);
  }

  get configured() {
    return !!env().BACKUP_ENCRYPTION_KEY;
  }
  get toolsFound() {
    return !!findTool('pg_dump') && !!findTool('pg_restore');
  }

  private assertReady() {
    void this.key;
    if (!this.toolsFound) throw new AppError('BACKUP_TOOLS_MISSING', 'أدوات PostgreSQL (pg_dump و pg_restore) مش موجودة على الجهاز — حدد مكانها في PG_BIN_DIR', HttpStatus.CONFLICT);
  }

  /** One job at a time (backup, restore test or restore). */
  private async exclusive<T>(job: string, fn: () => Promise<T>): Promise<T> {
    if (this.busy) throw new AppError('BACKUP_BUSY', `فيه عملية شغالة دلوقتي (${this.busy}) — استنى لحد ما تخلص`, HttpStatus.CONFLICT, { busy: this.busy });
    this.busy = job;
    try {
      return await fn();
    } finally {
      this.busy = null;
    }
  }

  // ───────────────────────── status ─────────────────────────

  async status() {
    const policy = await this.settings.get('backup.policy');
    const [lastSuccess, lastAttempt, lastVerified, counts] = await Promise.all([
      this.prisma.backupLog.findFirst({ where: { kind: { in: ['AUTO', 'MANUAL', 'PRE_RESTORE'] }, status: { in: ['SUCCESS', 'VERIFIED'] } }, orderBy: { startedAt: 'desc' } }),
      this.prisma.backupLog.findFirst({ where: { kind: { in: ['AUTO', 'MANUAL'] } }, orderBy: { startedAt: 'desc' } }),
      this.prisma.backupLog.findFirst({ where: { verifiedAt: { not: null } }, orderBy: { verifiedAt: 'desc' } }),
      this.prisma.backupLog.aggregate({ where: { prunedAt: null, status: { in: ['SUCCESS', 'VERIFIED'] }, kind: { not: 'RESTORE' } }, _count: { _all: true }, _sum: { sizeBytes: true } }),
    ]);
    const secondary = this.secondaryDir;
    let secondaryReachable: boolean | null = null;
    if (secondary) secondaryReachable = await fs.access(secondary).then(() => true, () => false);
    const lastAutoOrManual = await this.lastRegular();
    const nextDueAt = policy.enabled && this.configured ? new Date((lastAutoOrManual?.startedAt.getTime() ?? 0) + policy.everyMinutes * 60_000) : null;
    return {
      configured: this.configured,
      toolsFound: this.toolsFound,
      busy: this.busy,
      maintenance: maintenance.active,
      policy,
      dir: this.dir,
      secondary: { configured: !!secondary, path: secondary, reachable: secondaryReachable },
      cloud: { configured: !!this.cloud, name: this.cloud?.name ?? null },
      lastSuccess: lastSuccess ? this.view(lastSuccess) : null,
      lastAttempt: lastAttempt ? this.view(lastAttempt) : null,
      lastVerified: lastVerified ? this.view(lastVerified) : null,
      nextDueAt: nextDueAt && nextDueAt.getTime() < Date.now() ? new Date() : nextDueAt,
      kept: { count: counts._count._all, bytes: Number(counts._sum.sizeBytes ?? 0) },
    };
  }

  private lastRegular() {
    return this.prisma.backupLog.findFirst({ where: { kind: { in: ['AUTO', 'MANUAL'] }, status: { in: ['SUCCESS', 'VERIFIED'] } }, orderBy: { startedAt: 'desc' } });
  }

  view(r: BackupLog) {
    const m = r.manifest as Omit<Manifest, 'files'> & { files: { count: number; bytes: number } } | null;
    return {
      id: r.id,
      name: r.name,
      kind: r.kind,
      status: r.status,
      sizeBytes: r.sizeBytes === null ? null : Number(r.sizeBytes),
      sha256: r.sha256,
      copies: r.copies as unknown as Copy[],
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
      error: r.error,
      verifiedAt: r.verifiedAt,
      verifyResult: r.verifyResult as unknown as VerifyResult | null,
      prunedAt: r.prunedAt,
      available: r.kind !== 'RESTORE' && !r.prunedAt && (r.status === 'SUCCESS' || r.status === 'VERIFIED'),
      restoredFrom: r.kind === 'RESTORE' ? ((r.manifest as { restoredFrom?: string } | null)?.restoredFrom ?? null) : null,
      rows: m?.totals?.rows ?? null,
      tables: m ? Object.keys(m.tables ?? {}).length : null,
      files: m?.files ? { count: m.files.count, bytes: m.files.bytes } : null,
      migration: m?.database?.latestMigration ?? null,
      triggeredById: r.triggeredById,
    };
  }

  async list(query: unknown) {
    const q = parse(z.object({ includePruned: z.coerce.boolean().default(false), limit: z.coerce.number().int().min(1).max(500).default(100) }), query);
    const rows = await this.prisma.backupLog.findMany({ where: q.includePruned ? {} : { prunedAt: null }, orderBy: { startedAt: 'desc' }, take: q.limit });
    const users = await this.prisma.user.findMany({ where: { id: { in: rows.map((r) => r.triggeredById).filter((x): x is string => !!x) } }, select: { id: true, displayName: true } });
    const names = new Map(users.map((u) => [u.id, u.displayName]));
    return rows.map((r) => ({ ...this.view(r), triggeredBy: r.triggeredById ? (names.get(r.triggeredById) ?? null) : null }));
  }

  // ───────────────────────── backup ─────────────────────────

  async run(kind: 'AUTO' | 'MANUAL', req?: AppRequest) {
    this.assertReady();
    if (maintenance.active) throw new AppError('MAINTENANCE', 'النظام في وضع الصيانة', HttpStatus.SERVICE_UNAVAILABLE);
    const row = await this.exclusive(kind === 'AUTO' ? 'نسخة تلقائية' : 'نسخة يدوية', () => this.backupNow(kind, req?.user?.id ?? null));
    if (req) await this.audit.recordStandalone(auditCtx(req), { action: 'backup.run', entityType: 'BackupLog', entityId: row.id, after: { name: row.name, status: row.status, error: row.error } });
    return this.view(row);
  }

  /** The backup itself (caller holds the job lock). Never throws: a failure is recorded on the row. */
  private async backupNow(kind: Kind, actorId: string | null): Promise<BackupLog> {
    const policy = await this.settings.get('backup.policy');
    const started = new Date();
    let name = `saadawy-${stamp(started)}-${kind.toLowerCase().replace('_', '-')}.sdbk`;
    if (await this.prisma.backupLog.findUnique({ where: { name } })) name = name.replace('.sdbk', `-${Date.now() % 1000}.sdbk`);
    const row = await this.prisma.backupLog.create({ data: { kind, status: 'RUNNING', target: 'LOCAL', name, filePath: name, triggeredById: actorId, startedAt: started } });
    const tmp = join(this.dir, `.${name}.dump`);
    try {
      await fs.mkdir(this.dir, { recursive: true });
      const files = policy.includeFiles ? (await this.vault().sync(resolve(env().STORAGE_DIR))).files : [];
      const db = await this.dumpConsistent(tmp);
      const manifest: Manifest = {
        format: 1,
        app: 'saadawy-erp',
        name,
        kind,
        createdAt: started.toISOString(),
        ...db,
        files: { count: files.length, bytes: files.reduce((s, f) => s + f.s, 0), list: files },
      };
      const out = join(this.dir, name);
      const sealed = await sealDatabaseArchive(manifest, tmp, out, this.key);
      const copies: Copy[] = [];
      if (policy.secondary && this.secondaryDir) copies.push(await this.copySecondary(name, sealed.sha256, policy.includeFiles));
      if (policy.cloud && this.cloud && (await this.cloudDue(policy))) copies.push(await this.copyCloud(name, sealed.size));
      const { list: _list, ...filesSummary } = manifest.files;
      const done = await this.prisma.backupLog.update({
        where: { id: row.id },
        data: {
          status: 'SUCCESS',
          sizeBytes: BigInt(sealed.size),
          sha256: sealed.sha256,
          copies: copies as unknown as Prisma.InputJsonValue,
          manifest: { ...manifest, files: filesSummary } as unknown as Prisma.InputJsonValue,
          finishedAt: new Date(),
        },
      });
      await this.prune(policy).catch((e) => this.log.error(`retention failed: ${msg(e)}`));
      return done;
    } catch (e) {
      this.log.error(`backup ${name} failed: ${msg(e)}`);
      await fs.rm(join(this.dir, `${name}.part`), { force: true });
      return this.prisma.backupLog.update({ where: { id: row.id }, data: { status: 'FAILED', error: msg(e), finishedAt: new Date() } });
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }

  /**
   * pg_dump runs on a snapshot exported from this transaction, so the row counts written in the manifest describe
   * exactly the data inside the dump even while cashiers keep selling.
   */
  private dumpConsistent(dumpPath: string) {
    const conn = parseDbUrl(env().DATABASE_URL);
    return this.prisma.$transaction(
      async (tx) => {
        const [{ snap }] = await tx.$queryRaw<{ snap: string }[]>`SELECT pg_export_snapshot() AS snap`;
        const tables = await tx.$queryRaw<{ t: string }[]>`SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`;
        const counts: Record<string, number> = {};
        for (const { t } of tables) {
          const [{ n }] = await tx.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*)::bigint AS n FROM "${t.replace(/"/g, '""')}"`);
          counts[t] = Number(n);
        }
        const [j] = await tx.$queryRaw<{ d: string; c: string }[]>`SELECT coalesce(sum(debit), 0)::text AS d, coalesce(sum(credit), 0)::text AS c FROM journal_lines`;
        const migs = await tx.$queryRaw<{ m: string }[]>`SELECT migration_name AS m FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name`;
        const [{ v }] = await tx.$queryRaw<{ v: string }[]>`SELECT current_setting('server_version') AS v`;
        await runTool('pg_dump', conn, ['--format=custom', '--no-owner', '--no-privileges', `--snapshot=${snap}`, '--file', dumpPath]);
        return {
          database: { name: conn.database, serverVersion: v, latestMigration: migs.at(-1)?.m ?? null, migrations: migs.length },
          tables: counts,
          totals: { rows: Object.values(counts).reduce((s, n) => s + n, 0), journalDebit: j.d, journalCredit: j.c },
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60 * 60_000, maxWait: 30_000 },
    );
  }

  private async copySecondary(name: string, sha256: string, withFiles: boolean): Promise<Copy> {
    const dir = this.secondaryDir!;
    const at = new Date().toISOString();
    try {
      await fs.mkdir(dir, { recursive: true });
      const dest = join(dir, name);
      await fs.copyFile(join(this.dir, name), `${dest}.part`);
      await fs.rename(`${dest}.part`, dest);
      if ((await sha256File(dest)) !== sha256) throw new Error('النسخة على الجهاز التاني مش مطابقة للأصل');
      if (withFiles) await this.vault().mirrorTo(join(dir, 'files'));
      return { target: 'SECONDARY', ok: true, at, sizeBytes: (await fs.stat(dest)).size };
    } catch (e) {
      return { target: 'SECONDARY', ok: false, at, error: msg(e) };
    }
  }

  private async cloudDue(policy: Policy) {
    const recent = await this.prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*)::bigint AS n FROM backup_logs
      WHERE "prunedAt" IS NULL AND "startedAt" > now() - make_interval(mins => ${policy.cloudEveryHours * 60 - 5}::int)
        AND copies @> '[{"target":"CLOUD","ok":true}]'::jsonb`;
    return Number(recent[0].n) === 0;
  }

  private async copyCloud(name: string, size: number): Promise<Copy> {
    const at = new Date().toISOString();
    const cloud = this.cloud!;
    try {
      await cloud.put(`archives/${name}`, join(this.dir, name));
      const remote = await cloud.head(`archives/${name}`);
      if (remote !== size) throw new Error('حجم النسخة السحابية مش مطابق');
      // Stored files: upload the ones the cloud does not have yet.
      const vault = this.vault();
      const idx = await vault.readIndex();
      let changed = false;
      for (const [rel, entry] of Object.entries(idx.entries)) {
        if (entry.cloud) continue;
        await cloud.put(`files/${rel}.enc`, vault.path(rel));
        entry.cloud = true;
        changed = true;
      }
      if (changed) {
        await vault.writeIndex(idx);
        await cloud.put('files/index.json', join(vault.dir, 'index.json'));
      }
      return { target: 'CLOUD', ok: true, at, sizeBytes: size };
    } catch (e) {
      return { target: 'CLOUD', ok: false, at, error: msg(e) };
    }
  }

  // ───────────────────────── retention ─────────────────────────

  async prune(policy?: Policy) {
    const p = policy ?? (await this.settings.get('backup.policy'));
    const rows = await this.prisma.backupLog.findMany({ where: { prunedAt: null, kind: { not: 'RESTORE' } }, select: { id: true, kind: true, status: true, startedAt: true, name: true, copies: true } });
    const ids = new Set(pickToPrune(rows, p));
    let pruned = 0;
    for (const r of rows.filter((x) => ids.has(x.id))) {
      await fs.rm(join(this.dir, r.name!), { force: true });
      if (this.secondaryDir) await fs.rm(join(this.secondaryDir, r.name!), { force: true }).catch(() => undefined);
      const copies = r.copies as unknown as Copy[];
      if (this.cloud && copies.some((c) => c.target === 'CLOUD' && c.ok)) await this.cloud.delete(`archives/${r.name}`).catch((e) => this.log.warn(`cloud delete ${r.name}: ${msg(e)}`));
      await this.prisma.backupLog.update({ where: { id: r.id }, data: { prunedAt: new Date() } });
      pruned++;
    }
    // Failed attempts leave no archive behind; their rows are history only.
    return { pruned };
  }

  // ───────────────────────── restore test ─────────────────────────

  async verify(id: string, req?: AppRequest) {
    this.assertReady();
    const row = await this.available(id);
    const result = await this.exclusive('اختبار استعادة', () => this.verifyNow(row));
    if (req) await this.audit.recordStandalone(auditCtx(req), { action: 'backup.verify', entityType: 'BackupLog', entityId: row.id, after: { name: row.name, ok: result.ok, mismatches: result.mismatches.slice(0, 20), error: result.error } });
    return { ...this.view((await this.prisma.backupLog.findUnique({ where: { id: row.id } }))!), verifyResult: result };
  }

  private async available(id: string) {
    const row = await this.prisma.backupLog.findUnique({ where: { id: parse(uuid, id) } });
    if (!row || row.kind === 'RESTORE') throw notFound('النسخة الاحتياطية');
    if (row.prunedAt || !(row.status === 'SUCCESS' || row.status === 'VERIFIED')) throw new AppError('BACKUP_UNAVAILABLE', 'النسخة دي مش متاحة (فشلت أو اتمسحت حسب سياسة الاحتفاظ)', HttpStatus.CONFLICT);
    return row;
  }

  /** Where to read an archive from: the local folder, else the second device, else the cloud (downloaded). */
  private async locate(row: BackupLog): Promise<{ path: string; temp: boolean; from: string }> {
    const local = join(this.dir, row.name!);
    if (existsSync(local)) return { path: local, temp: false, from: 'LOCAL' };
    if (this.secondaryDir && existsSync(join(this.secondaryDir, row.name!))) return { path: join(this.secondaryDir, row.name!), temp: false, from: 'SECONDARY' };
    if (this.cloud && (row.copies as unknown as Copy[]).some((c) => c.target === 'CLOUD' && c.ok)) {
      const tmp = join(this.dir, `.${row.name}.download`);
      await fs.mkdir(this.dir, { recursive: true });
      await this.cloud.get(`archives/${row.name}`, tmp);
      return { path: tmp, temp: true, from: 'CLOUD' };
    }
    throw new AppError('BACKUP_FILE_MISSING', 'ملف النسخة مش موجود في أي مكان (الجهاز، الجهاز التاني، السحابة)', HttpStatus.CONFLICT);
  }

  /** Drops every restore-test database of this database (left by this run or by a crash), without waiting. */
  private scratchDrop: Promise<void> = Promise.resolve();
  private dropScratch(database: string) {
    this.scratchDrop = this.scratchDrop.then(async () => {
      const rows = await this.prisma.$queryRaw<{ d: string }[]>`SELECT datname AS d FROM pg_database WHERE datname LIKE ${`${database.slice(0, 40)}_restore_test_%`}`;
      for (const { d } of rows) await this.prisma.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${d.replace(/"/g, '""')}" WITH (FORCE)`).catch((e) => this.log.warn(`drop ${d}: ${msg(e)}`));
    }).catch(() => undefined);
  }
  /** Tests wait for the background clean-up. */
  settled() {
    return this.scratchDrop;
  }

  private async verifyNow(row: BackupLog): Promise<VerifyResult> {
    const t0 = Date.now();
    const result: VerifyResult = { ok: false, at: new Date().toISOString(), durationMs: 0, tables: 0, rows: 0, mismatches: [], filesChecked: 0, filesMissing: 0, copies: [] };
    const conn = parseDbUrl(env().DATABASE_URL);
    // A fresh name each time: dropping a database is slow (it forces a checkpoint), so the old one is dropped in the background.
    const scratch = `${conn.database.slice(0, 40)}_restore_test_${Date.now().toString(36)}`;
    const tmp = join(this.dir, `.${row.name}.verify.dump`);
    let located: Awaited<ReturnType<BackupService['locate']>> | null = null;
    try {
      // Every copy must match the fingerprint recorded when the archive was written.
      for (const c of row.copies as unknown as Copy[]) {
        if (!c.ok) continue;
        try {
          if (c.target === 'SECONDARY') {
            const p = this.secondaryDir ? join(this.secondaryDir, row.name!) : null;
            const ok = !!p && existsSync(p) && (await sha256File(p)) === row.sha256;
            result.copies.push({ target: 'SECONDARY', ok, ...(ok ? {} : { error: 'النسخة على الجهاز التاني ناقصة أو مختلفة' }) });
          } else if (this.cloud) {
            const size = await this.cloud.head(`archives/${row.name}`);
            const ok = size === Number(row.sizeBytes);
            result.copies.push({ target: 'CLOUD', ok, ...(ok ? {} : { error: size === null ? 'النسخة السحابية مش موجودة' : 'حجم النسخة السحابية مختلف' }) });
          }
        } catch (e) {
          result.copies.push({ target: c.target, ok: false, error: msg(e) });
        }
      }
      located = await this.locate(row);
      if ((await sha256File(located.path)) !== row.sha256) throw new ArchiveIntegrityError('بصمة الملف مش مطابقة — الملف اتعدل أو اتلف');
      const manifest = await openDatabaseArchive<Manifest>(located.path, this.key, tmp);
      await this.prisma.$executeRawUnsafe(`CREATE DATABASE "${scratch}"`);
      try {
        await runTool('pg_restore', { ...conn, database: scratch }, ['--clean', '--if-exists', '--no-owner', '--no-privileges', '--single-transaction', tmp]);
        const client = new PrismaClient({ datasourceUrl: withDatabase(env().DATABASE_URL, scratch) });
        try {
          for (const [t, expected] of Object.entries(manifest.tables)) {
            const [{ n }] = await client.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*)::bigint AS n FROM "${t.replace(/"/g, '""')}"`).catch(() => [{ n: -1n }]);
            result.tables++;
            result.rows += Math.max(0, Number(n));
            if (Number(n) !== expected) result.mismatches.push(`${t}: ${Number(n) < 0 ? 'الجدول مش موجود' : `${n} بدل ${expected}`}`);
          }
          const [j] = await client.$queryRaw<{ d: string; c: string }[]>`SELECT coalesce(sum(debit), 0)::text AS d, coalesce(sum(credit), 0)::text AS c FROM journal_lines`;
          if (j.d !== manifest.totals.journalDebit || j.c !== manifest.totals.journalCredit) result.mismatches.push(`القيود: مدين ${j.d} / دائن ${j.c} بدل ${manifest.totals.journalDebit} / ${manifest.totals.journalCredit}`);
          const [m] = await client.$queryRaw<{ m: string | null }[]>`SELECT max(migration_name) AS m FROM _prisma_migrations WHERE finished_at IS NOT NULL`;
          if (m.m !== manifest.database.latestMigration) result.mismatches.push(`إصدار قاعدة البيانات: ${m.m} بدل ${manifest.database.latestMigration}`);
        } finally {
          await client.$disconnect();
        }
      } finally {
        this.dropScratch(conn.database);
      }
      const fallbacks = this.secondaryDir ? [join(this.secondaryDir, 'files')] : [];
      result.filesChecked = manifest.files.list.length;
      const missing = await this.vault().missing(manifest.files.list, fallbacks);
      result.filesMissing = missing.length;
      if (missing.length) result.mismatches.push(`${missing.length} ملف (صور/إيصالات) مش موجود في النسخة: ${missing.slice(0, 3).join('، ')}`);
      result.ok = result.mismatches.length === 0 && result.copies.every((c) => c.ok);
    } catch (e) {
      result.error = msg(e);
    } finally {
      await fs.rm(tmp, { force: true });
      if (located?.temp) await fs.rm(located.path, { force: true });
    }
    result.durationMs = Date.now() - t0;
    await this.prisma.backupLog.update({
      where: { id: row.id },
      data: { verifiedAt: new Date(), verifyResult: result as unknown as Prisma.InputJsonValue, status: result.ok ? 'VERIFIED' : 'SUCCESS' },
    });
    return result;
  }

  // ───────────────────────── restore ─────────────────────────

  /**
   * Replaces the live database with an archive. Double confirmation: the typed word and the user's own password.
   * A fresh safety backup is taken first, the restore runs in one transaction (all or nothing), then everyone signs
   * in again and the website gets a full stock/price push.
   */
  async restore(id: string, body: unknown, req: AppRequest) {
    const input = parse(z.object({ password: z.string().min(1).max(200), confirm: z.string().trim() }), body);
    if (!RESTORE_WORDS.includes(input.confirm)) throw new AppError('CONFIRMATION_REQUIRED', 'اكتب كلمة "استعادة" للتأكيد', HttpStatus.UNPROCESSABLE_ENTITY);
    const me = await this.prisma.user.findUnique({ where: { id: req.user!.id }, select: { passwordHash: true } });
    if (!me || !(await verifyPassword(me.passwordHash, input.password))) throw new AppError('PASSWORD_INVALID', 'كلمة المرور غير صحيحة', HttpStatus.UNPROCESSABLE_ENTITY);
    this.assertReady();
    const row = await this.available(id);
    const manifest = row.manifest as unknown as Manifest;
    const [{ m: current }] = await this.prisma.$queryRaw<{ m: string | null }[]>`SELECT max(migration_name) AS m FROM _prisma_migrations WHERE finished_at IS NOT NULL`;
    if (manifest.database.latestMigration !== current) {
      throw new AppError('BACKUP_VERSION_MISMATCH', `النسخة معمولة على إصدار تاني من النظام (${manifest.database.latestMigration}) — الحالي ${current}. استعادتها محتاجة نفس الإصدار`, HttpStatus.CONFLICT);
    }
    const ctx = auditCtx(req);
    return this.exclusive('استعادة', async () => {
      maintenance.active = true;
      maintenance.since = new Date();
      const startedAt = new Date();
      const tmp = join(this.dir, `.${row.name}.restore.dump`);
      let located: Awaited<ReturnType<BackupService['locate']>> | null = null;
      let safety: BackupLog | null = null;
      try {
        // 1) Safety copy of what is about to be replaced.
        safety = await this.backupNow('PRE_RESTORE', req.user!.id);
        if (safety.status !== 'SUCCESS') throw new Error(`تعذر عمل نسخة أمان قبل الاستعادة: ${safety.error}`);
        // 2) Decrypt and check the archive before touching anything.
        located = await this.locate(row);
        if ((await sha256File(located.path)) !== row.sha256) throw new ArchiveIntegrityError('بصمة الملف مش مطابقة — الملف اتعدل أو اتلف');
        const sealed = await openDatabaseArchive<Manifest>(located.path, this.key, tmp);
        // 3) The backup history survives the restore (it describes files on disk, not shop data).
        const history = await this.prisma.backupLog.findMany();
        // 4) All or nothing.
        // Never wait forever on a lock: fail (nothing changes, it is one transaction) and say so.
        await runTool('pg_restore', parseDbUrl(env().DATABASE_URL), ['--clean', '--if-exists', '--no-owner', '--no-privileges', '--single-transaction', tmp], { PGOPTIONS: '-c lock_timeout=60000' });
        // 5) After the swap.
        const files = await this.vault().restore(sealed.files.list, resolve(env().STORAGE_DIR), this.secondaryDir ? [join(this.secondaryDir, 'files')] : []);
        const log = await this.prisma.$transaction(async (tx) => {
          await tx.backupLog.deleteMany({});
          await tx.backupLog.createMany({ data: history.map((h) => ({ ...h, copies: h.copies as Prisma.InputJsonValue, manifest: (h.manifest ?? Prisma.DbNull) as Prisma.InputJsonValue, verifyResult: (h.verifyResult ?? Prisma.DbNull) as Prisma.InputJsonValue })) });
          // Everyone signs in again: sessions in the archive belong to the past.
          await tx.userSession.deleteMany({});
          // The website gets the restored stock and prices (orders placed after the archive are pulled again).
          await tx.$executeRaw`
            INSERT INTO outbox_events (id, topic, "aggregateType", "aggregateId", payload, "coalesceKey", destination, status, attempts, "nextAttemptAt", "createdAt")
            SELECT gen_random_uuid(), 'product.changed', 'Product', p.id, '{}'::jsonb, 'product:' || p.id, 'WEBSITE', 'PENDING', 0, now(), now()
            FROM products p WHERE p."publishOnWebsite"
            ON CONFLICT ("coalesceKey") WHERE status = 'PENDING' AND "coalesceKey" IS NOT NULL DO NOTHING`;
          const log = await tx.backupLog.create({
            data: { kind: 'RESTORE', status: 'SUCCESS', target: 'LOCAL', filePath: row.name, triggeredById: req.user!.id, startedAt, finishedAt: new Date(), manifest: { restoredFrom: row.name, archiveCreatedAt: manifest.createdAt, safetyBackup: safety!.name, files } as unknown as Prisma.InputJsonValue },
          });
          await this.audit.record(tx, ctx, { action: 'backup.restore', entityType: 'BackupLog', entityId: row.id, after: { restoredFrom: row.name, archiveCreatedAt: manifest.createdAt, safetyBackup: safety!.name, source: located!.from, files } });
          return log;
        });
        return { ok: true, restoredFrom: this.view(row), safetyBackup: safety.name, files, logId: log.id, signInAgain: true };
      } catch (e) {
        const error = msg(e);
        this.log.error(`restore of ${row.name} failed: ${error}`);
        await this.prisma.backupLog
          .create({ data: { kind: 'RESTORE', status: 'FAILED', target: 'LOCAL', filePath: row.name, triggeredById: req.user!.id, startedAt, finishedAt: new Date(), error, manifest: { restoredFrom: row.name, safetyBackup: safety?.name ?? null } as Prisma.InputJsonValue } })
          .catch(() => undefined);
        await this.audit.recordStandalone(ctx, { action: 'backup.restore_failed', entityType: 'BackupLog', entityId: row.id, after: { restoredFrom: row.name, error } }).catch(() => undefined);
        throw new AppError('RESTORE_FAILED', `الاستعادة فشلت ومحدش اتغير في البيانات: ${error}`, HttpStatus.INTERNAL_SERVER_ERROR);
      } finally {
        await fs.rm(tmp, { force: true });
        if (located?.temp) await fs.rm(located.path, { force: true });
        maintenance.active = false;
        maintenance.since = null;
      }
    });
  }

  /**
   * Disaster recovery on a NEW master host (admin command line only — cli.js restore-file): the backup list lives in
   * the database that was lost, so the archive is given as a file (copied from the NAS, the cloud or a USB stick).
   * Same safeguards as the screen: integrity, same database version, safety copy first, one transaction.
   * Stored files come back from a "files" vault next to the archive, in BACKUP_DIR or on the second device.
   */
  async restoreFile(filePath: string) {
    this.assertReady();
    const path = resolve(filePath);
    if (!existsSync(path)) throw new AppError('BACKUP_FILE_MISSING', `الملف مش موجود: ${path}`, HttpStatus.NOT_FOUND);
    return this.exclusive('استعادة من ملف', async () => {
      await fs.mkdir(this.dir, { recursive: true });
      const tmp = join(this.dir, `.restore-file-${Date.now()}.dump`);
      const startedAt = new Date();
      try {
        const sealed = await openDatabaseArchive<Manifest>(path, this.key, tmp);
        const [{ m: current }] = await this.prisma.$queryRaw<{ m: string | null }[]>`SELECT max(migration_name) AS m FROM _prisma_migrations WHERE finished_at IS NOT NULL`;
        if (sealed.database.latestMigration !== current) {
          throw new AppError('BACKUP_VERSION_MISMATCH', `النسخة معمولة على إصدار تاني (${sealed.database.latestMigration}) — الحالي ${current}. ثبّت نفس الإصدار الأول`, HttpStatus.CONFLICT);
        }
        maintenance.active = true;
        maintenance.since = new Date();
        const users = await this.prisma.user.count();
        const safety = users > 0 ? await this.backupNow('PRE_RESTORE', null) : null;
        if (safety && safety.status !== 'SUCCESS') throw new Error(`تعذر عمل نسخة أمان قبل الاستعادة: ${safety.error}`);
        const history = await this.prisma.backupLog.findMany();
        await runTool('pg_restore', parseDbUrl(env().DATABASE_URL), ['--clean', '--if-exists', '--no-owner', '--no-privileges', '--single-transaction', tmp], { PGOPTIONS: '-c lock_timeout=60000' });
        const fallbacks = [join(resolve(path, '..'), 'files'), ...(this.secondaryDir ? [join(this.secondaryDir, 'files')] : [])];
        const files = await this.vault().restore(sealed.files.list, resolve(env().STORAGE_DIR), fallbacks);
        await this.prisma.$transaction(async (tx) => {
          // Rows of this installation (e.g. the safety copy) join the history restored from the archive.
          const known = new Set((await tx.backupLog.findMany({ select: { id: true } })).map((r) => r.id));
          const extra = history.filter((h) => !known.has(h.id) && !(h.name && sealed.name === h.name));
          if (extra.length) await tx.backupLog.createMany({ data: extra.map((h) => ({ ...h, copies: h.copies as Prisma.InputJsonValue, manifest: (h.manifest ?? Prisma.DbNull) as Prisma.InputJsonValue, verifyResult: (h.verifyResult ?? Prisma.DbNull) as Prisma.InputJsonValue })), skipDuplicates: true });
          await tx.userSession.deleteMany({});
          await tx.$executeRaw`
            INSERT INTO outbox_events (id, topic, "aggregateType", "aggregateId", payload, "coalesceKey", destination, status, attempts, "nextAttemptAt", "createdAt")
            SELECT gen_random_uuid(), 'product.changed', 'Product', p.id, '{}'::jsonb, 'product:' || p.id, 'WEBSITE', 'PENDING', 0, now(), now()
            FROM products p WHERE p."publishOnWebsite"
            ON CONFLICT ("coalesceKey") WHERE status = 'PENDING' AND "coalesceKey" IS NOT NULL DO NOTHING`;
          await tx.backupLog.create({ data: { kind: 'RESTORE', status: 'SUCCESS', target: 'LOCAL', filePath: path, startedAt, finishedAt: new Date(), manifest: { restoredFrom: sealed.name, archiveCreatedAt: sealed.createdAt, safetyBackup: safety?.name ?? null, files, via: 'cli' } as unknown as Prisma.InputJsonValue } });
          await this.audit.record(tx, {}, { action: 'backup.restore', entityType: 'BackupLog', after: { restoredFrom: sealed.name, archiveCreatedAt: sealed.createdAt, file: path, safetyBackup: safety?.name ?? null, files, via: 'cli' } });
        });
        return { ok: true, restoredFrom: sealed.name, archiveCreatedAt: sealed.createdAt, rows: sealed.totals.rows, safetyBackup: safety?.name ?? null, files };
      } finally {
        await fs.rm(tmp, { force: true });
        maintenance.active = false;
        maintenance.since = null;
      }
    });
  }

  /** The encrypted archive itself, to keep on a USB stick. Useless without the encryption passphrase. */
  async download(id: string, req: AppRequest) {
    const row = await this.available(id);
    const located = await this.locate(row);
    await this.audit.recordStandalone(auditCtx(req), { action: 'backup.download', entityType: 'BackupLog', entityId: row.id, after: { name: row.name } });
    const stream = createReadStream(located.path);
    if (located.temp) stream.on('close', () => void fs.rm(located.path, { force: true }));
    return { name: row.name!, stream, size: Number(row.sizeBytes) };
  }

  async setPolicy(body: unknown, req: AppRequest) {
    return this.settings.set('backup.policy', (body as { value?: unknown })?.value, auditCtx(req));
  }

  // ───────────────────────── schedule ─────────────────────────

  /** Called every minute: takes the hourly backup when due and the periodic restore test. */
  async tick() {
    if (maintenance.active || this.busy || !this.configured || !this.toolsFound) return { skipped: true };
    const policy = await this.settings.get('backup.policy');
    if (!policy.enabled) return { skipped: true };
    const last = await this.prisma.backupLog.findFirst({ where: { kind: { in: ['AUTO', 'MANUAL'] } }, orderBy: { startedAt: 'desc' } });
    const lastOk = await this.lastRegular();
    // After a failure, retry every 10 minutes instead of waiting a whole interval.
    const due = !lastOk || Date.now() - lastOk.startedAt.getTime() >= policy.everyMinutes * 60_000;
    const backoff = last?.status === 'FAILED' && Date.now() - last.startedAt.getTime() < 10 * 60_000;
    if (due && !backoff) {
      const row = await this.exclusive('نسخة تلقائية', () => this.backupNow('AUTO', null));
      return { ran: 'backup', status: row.status };
    }
    if (policy.verifyEveryDays > 0) {
      const lastVerify = await this.prisma.backupLog.findFirst({ where: { verifiedAt: { not: null } }, orderBy: { verifiedAt: 'desc' } });
      if (!lastVerify || Date.now() - lastVerify.verifiedAt!.getTime() >= policy.verifyEveryDays * 24 * 3_600_000) {
        if (lastOk) {
          const r = await this.exclusive('اختبار استعادة', () => this.verifyNow(lastOk));
          return { ran: 'verify', ok: r.ok };
        }
      }
    }
    return { ran: null };
  }
}

/** Checks every minute (not under tests, where jobs are triggered explicitly). */
@Injectable()
export class BackupScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer: NodeJS.Timeout | null = null;
  constructor(private readonly backups: BackupService) {}
  onApplicationBootstrap() {
    if (env().NODE_ENV === 'test' || env().DISABLE_JOBS) return;
    this.timer = setInterval(() => void this.backups.tick().catch(() => undefined), 60_000);
    this.timer.unref();
  }
  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }
}

@Controller('backups')
@RequirePermission('backup.manage')
export class BackupController {
  constructor(private readonly backups: BackupService) {}

  @Get('status')
  status() {
    return this.backups.status();
  }

  @Get()
  list(@Query() q: unknown) {
    return this.backups.list(q);
  }

  @Post('run')
  @HttpCode(200)
  run(@Req() req: AppRequest) {
    return this.backups.run('MANUAL', req);
  }

  @Put('policy')
  async policy(@Body() body: unknown, @Req() req: AppRequest) {
    return { value: await this.backups.setPolicy(body, req) };
  }

  @Post(':id/verify')
  @HttpCode(200)
  verify(@Param('id') id: string, @Req() req: AppRequest) {
    return this.backups.verify(id, req);
  }

  @Post(':id/restore')
  @HttpCode(200)
  restore(@Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.backups.restore(id, body, req);
  }

  @Get(':id/download')
  async download(@Param('id') id: string, @Req() req: AppRequest, @Res({ passthrough: true }) res: Response) {
    const f = await this.backups.download(id, req);
    res.setHeader('Content-Disposition', `attachment; filename="${f.name}"`);
    res.setHeader('Content-Length', String(f.size));
    return new StreamableFile(f.stream, { type: 'application/octet-stream' });
  }
}
