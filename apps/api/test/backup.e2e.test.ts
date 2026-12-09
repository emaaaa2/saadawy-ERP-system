import { randomUUID } from 'node:crypto';
import { existsSync, promises as fs, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Backups need a key and folders before the app reads its configuration.
const ROOT = resolve(__dirname, '../../../.local/test-backups');
process.env.BACKUP_DIR = join(ROOT, 'main');
process.env.BACKUP_SECONDARY_DIR = join(ROOT, 'nas');
process.env.BACKUP_ENCRYPTION_KEY = 'test-only backup passphrase 2026';

import { BackupService } from '../src/backup/backup.service';
import { FolderCloud } from '../src/backup/cloud';
import { findTool } from '../src/backup/pg-tools';
import { maintenance } from '../src/common/system';
import { env, resetEnvCache } from '../src/config/env';
import { NotificationsService } from '../src/notifications/notifications.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { Client, createTestApp, OWNER, resetDatabase, setupOwner } from './app';

/**
 * Phase 17 — backups. Definition of done: a real restore onto a clean database. Every archive is rebuilt in a
 * scratch database and compared table by table with the counts sealed inside it; then the live (test) database is
 * replaced by an older archive and checked, and the restore is undone from the automatic safety copy.
 */
describe.skipIf(!findTool('pg_dump'))('backups', () => {
  let app: INestApplication;
  let owner: Client;
  let prisma: PrismaService;
  let backups: BackupService;
  let cloud: FolderCloud;
  const image = `products/${randomUUID()}/${randomUUID()}.jpg`;
  const imageBytes = Buffer.from(`fake-jpeg-${'x'.repeat(5000)}`);
  const storage = () => resolve(env().STORAGE_DIR);

  const run = async () => {
    const r = await owner.post('/backups/run');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body;
  };
  const count = async (t: string) => Number((await prisma.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*)::bigint AS n FROM "${t}"`))[0].n);

  beforeAll(async () => {
    await fs.rm(ROOT, { recursive: true, force: true });
    resetEnvCache();
    await resetDatabase();
    app = await createTestApp();
    prisma = app.get(PrismaService);
    backups = app.get(BackupService);
    cloud = new FolderCloud(join(ROOT, 'cloud'));
    backups.setCloud(cloud);
    owner = (await setupOwner(app)).client;
    await fs.mkdir(join(storage(), image, '..'), { recursive: true });
    await fs.writeFile(join(storage(), image), imageBytes);
    const p = await owner.post('/products', { nameAr: 'سيروم فيتامين سي', purchaseCost: '100', salePrice: '250', publishOnWebsite: true, variants: [{ openingStock: [{ quantity: 5 }] }] });
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    // As if the website already had everything.
    await prisma.outboxEvent.updateMany({ data: { status: 'SENT' } });
  });
  afterAll(async () => {
    maintenance.active = false;
    await backups?.settled();
    await app?.close();
    await fs.rm(join(storage(), image.split('/').slice(0, 2).join('/')), { recursive: true, force: true });
  });

  it('refuses to run without the encryption key, and only for backup.manage', async () => {
    process.env.BACKUP_ENCRYPTION_KEY = '';
    resetEnvCache();
    expect((await owner.get('/backups/status')).body.configured).toBe(false);
    const r = await owner.post('/backups/run');
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('BACKUP_NOT_CONFIGURED');
    process.env.BACKUP_ENCRYPTION_KEY = 'test-only backup passphrase 2026';
    resetEnvCache();

    // The Owner role has everything except backup & restore (it can still be granted).
    const roles = (await owner.get('/roles')).body as { id: string; key: string }[];
    const branches = (await owner.get('/branches')).body;
    await owner.post('/users', { username: 'boss', displayName: 'boss', password: 'Temp1234pass', roleIds: [roles.find((x) => x.key === 'OWNER')!.id], branchIds: [branches[0].id] });
    const boss = new Client(app);
    await boss.login('boss', 'Temp1234pass');
    await boss.post('/auth/change-password', { currentPassword: 'Temp1234pass', newPassword: 'Final5678pass' });
    expect((await boss.get('/backups/status')).status).toBe(403);
    expect((await boss.post('/backups/run')).status).toBe(403);
    expect((await boss.put('/settings/backup.policy', { value: { enabled: false } })).status).toBe(403);
  });

  it('writes an encrypted archive with a sealed manifest, copies it to the NAS and the cloud, and vaults stored files', async () => {
    const b = await run();
    expect(b.status, b.error).toBe('SUCCESS');
    expect(b.kind).toBe('MANUAL');
    const file = join(env().BACKUP_DIR, b.name);
    const bytes = await fs.readFile(file);
    expect(bytes.length).toBe(b.sizeBytes);
    expect(bytes.subarray(0, 10).toString()).toBe('SAADAWYBK1');
    expect(bytes.includes(Buffer.from('PGDMP'))).toBe(false);
    expect(bytes.includes(Buffer.from('سيروم'))).toBe(false);
    // The manifest describes the data at that moment.
    const row = await prisma.backupLog.findUniqueOrThrow({ where: { id: b.id } });
    const manifest = row.manifest as { tables: Record<string, number>; files: { count: number }; database: { latestMigration: string } };
    expect(manifest.tables.products).toBe(1);
    expect(manifest.tables.users).toBe(await count('users'));
    // The newest folder under prisma/migrations (names sort by date).
    const latest = readdirSync(resolve(__dirname, '../../../prisma/migrations'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort().at(-1);
    expect(manifest.database.latestMigration).toBe(latest);
    expect(b.files.count).toBeGreaterThanOrEqual(1);
    // Copies: identical bytes on the second device, same size in the cloud.
    expect(b.copies.map((c: { target: string; ok: boolean }) => [c.target, c.ok])).toEqual([
      ['SECONDARY', true],
      ['CLOUD', true],
    ]);
    expect((await fs.readFile(join(env().BACKUP_SECONDARY_DIR!, b.name))).equals(bytes)).toBe(true);
    expect((await fs.stat(join(ROOT, 'cloud', 'archives', b.name))).size).toBe(bytes.length);
    // The image is in the vault (encrypted), on the NAS and in the cloud.
    const vaulted = await fs.readFile(join(env().BACKUP_DIR, 'files', `${image}.enc`));
    expect(vaulted.includes(Buffer.from('fake-jpeg'))).toBe(false);
    expect(existsSync(join(env().BACKUP_SECONDARY_DIR!, 'files', `${image}.enc`))).toBe(true);
    expect(existsSync(join(ROOT, 'cloud', 'files', `${image}.enc`))).toBe(true);

    // The cloud gets one copy per period, not one per hour.
    const again = await run();
    expect(again.copies.map((c: { target: string }) => c.target)).toEqual(['SECONDARY']);
    // Audit.
    const audit = await prisma.auditLog.findFirst({ where: { action: 'backup.run', entityId: b.id } });
    expect(audit).not.toBeNull();
  });

  it('restore test: rebuilds the archive in a clean scratch database and every count matches', async () => {
    const [latest] = (await owner.get('/backups')).body;
    const r = await owner.post(`/backups/${latest.id}/verify`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.verifyResult.error).toBeUndefined();
    expect(r.body.verifyResult.mismatches).toEqual([]);
    expect(r.body.verifyResult.ok).toBe(true);
    expect(r.body.verifyResult.tables).toBeGreaterThan(60);
    expect(r.body.verifyResult.rows).toBe(latest.rows);
    expect(r.body.verifyResult.filesMissing).toBe(0);
    expect(r.body.status).toBe('VERIFIED');
    // The scratch database is gone afterwards.
    await backups.settled();
    const dbs = await prisma.$queryRaw<{ datname: string }[]>`SELECT datname FROM pg_database WHERE datname LIKE '%restore_test%'`;
    expect(dbs).toEqual([]);
  }, 180_000);

  it('detects a damaged copy, a damaged archive and a wrong key', async () => {
    const b = await run();
    // Damaged NAS copy: the archive itself is fine, the copy is reported.
    const nas = join(env().BACKUP_SECONDARY_DIR!, b.name);
    const buf = await fs.readFile(nas);
    buf[200] ^= 0xff;
    await fs.writeFile(nas, buf);
    let r = (await owner.post(`/backups/${b.id}/verify`)).body.verifyResult;
    expect(r.ok).toBe(false);
    expect(r.copies).toEqual([{ target: 'SECONDARY', ok: false, error: expect.any(String) }]);
    expect(r.mismatches).toEqual([]);

    // Wrong key.
    process.env.BACKUP_ENCRYPTION_KEY = 'another passphrase entirely!!';
    resetEnvCache();
    r = (await owner.post(`/backups/${b.id}/verify`)).body.verifyResult;
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/مفتاح التشفير غلط/);
    process.env.BACKUP_ENCRYPTION_KEY = 'test-only backup passphrase 2026';
    resetEnvCache();

    // Damaged main archive: the fingerprint no longer matches.
    const main = join(env().BACKUP_DIR, b.name);
    const m = await fs.readFile(main);
    m[m.length - 40] ^= 0x01;
    await fs.writeFile(main, m);
    r = (await owner.post(`/backups/${b.id}/verify`)).body.verifyResult;
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/بصمة الملف/);
    // A damaged archive cannot be restored.
    const restore = await owner.post(`/backups/${b.id}/restore`, { confirm: 'استعادة', password: OWNER.password });
    expect(restore.status).toBe(500);
    expect(restore.body.error.code).toBe('RESTORE_FAILED');
    expect(await count('products')).toBe(1);
    // Retire it so later tests use good archives.
    await prisma.backupLog.update({ where: { id: b.id }, data: { prunedAt: new Date() } });
  }, 180_000);

  it('restores the live database to an archive (double confirmation), then undoes it from the safety copy', async () => {
    const before = await run();
    const productsThen = await count('products');
    const journalThen = await count('journal_lines');
    // Work done after the backup…
    const later = await owner.post('/products', { nameAr: 'منتج بعد النسخة', purchaseCost: '10', salePrice: '20', variants: [{ openingStock: [{ quantity: 3 }] }] });
    expect(later.status).toBe(201);
    await fs.rm(join(storage(), image));
    expect(await count('products')).toBe(productsThen + 1);

    // Double confirmation: the word and the user's password.
    expect((await owner.post(`/backups/${before.id}/restore`, { confirm: 'نعم', password: OWNER.password })).body.error.code).toBe('CONFIRMATION_REQUIRED');
    expect((await owner.post(`/backups/${before.id}/restore`, { confirm: 'استعادة', password: 'wrong-password' })).body.error.code).toBe('PASSWORD_INVALID');
    expect(await count('products')).toBe(productsThen + 1);

    const r = await owner.post(`/backups/${before.id}/restore`, { confirm: 'استعادة', password: OWNER.password });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.files.restored).toBe(1);
    expect(maintenance.active).toBe(false);

    // The data is exactly the archive's.
    expect(await count('products')).toBe(productsThen);
    expect(await count('journal_lines')).toBe(journalThen);
    expect(await prisma.product.findFirst({ where: { nameAr: 'منتج بعد النسخة' } })).toBeNull();
    expect((await fs.readFile(join(storage(), image))).equals(imageBytes)).toBe(true);

    // Everyone signs in again.
    expect((await owner.get('/backups/status')).status).toBe(401);
    await owner.login(OWNER.username, OWNER.password);
    const tb = await owner.get('/ledger/trial-balance');
    expect(tb.body.balanced).toBe(true);
    expect((await owner.get('/audit-logs/verify')).body.brokenAtId).toBeNull();
    expect(await prisma.auditLog.findFirst({ where: { action: 'backup.restore' } })).not.toBeNull();

    // The backup history survived (it describes files on disk), with the safety copy and the restore itself.
    const list = (await owner.get('/backups')).body as { name: string; kind: string; status: string }[];
    expect(list.some((x) => x.name === r.body.safetyBackup && x.kind === 'PRE_RESTORE')).toBe(true);
    const restoreRow = list.find((x) => x.kind === 'RESTORE') as unknown as { status: string; available: boolean; restoredFrom: string };
    expect(restoreRow).toMatchObject({ status: 'SUCCESS', available: false, restoredFrom: before.name });
    expect(list.filter((x) => x.kind === 'MANUAL')).toHaveLength(3); // 4 taken, the damaged one was retired

    // The website will get the restored stock and prices (everything had been sent before the backup).
    expect(await prisma.outboxEvent.count({ where: { topic: 'product.changed', status: 'PENDING' } })).toBe(1);

    // Undo: restore the safety copy → the later product is back.
    const safety = list.find((x) => x.name === r.body.safetyBackup) as unknown as { id: string };
    const undo = await owner.post(`/backups/${safety.id}/restore`, { confirm: 'استعادة', password: OWNER.password });
    expect(undo.status, JSON.stringify(undo.body)).toBe(200);
    await owner.login(OWNER.username, OWNER.password);
    expect(await count('products')).toBe(productsThen + 1);
    expect(await prisma.product.findFirst({ where: { nameAr: 'منتج بعد النسخة' } })).not.toBeNull();
  }, 180_000);

  it('refuses an archive from another database version, and blocks other requests while restoring', async () => {
    const b = await run();
    const row = await prisma.backupLog.findUniqueOrThrow({ where: { id: b.id } });
    await prisma.backupLog.update({ where: { id: b.id }, data: { manifest: { ...(row.manifest as object), database: { latestMigration: '20250101000000_old' } } } });
    const r = await owner.post(`/backups/${b.id}/restore`, { confirm: 'استعادة', password: OWNER.password });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('BACKUP_VERSION_MISMATCH');
    await prisma.backupLog.update({ where: { id: b.id }, data: { manifest: row.manifest as object } });

    maintenance.active = true;
    try {
      const blocked = await owner.get('/products');
      expect(blocked.status).toBe(503);
      expect(blocked.body.error.code).toBe('MAINTENANCE');
      expect((await owner.get('/system/health')).status).toBe(200);
      expect((await owner.get('/backups/status')).status).toBe(200);
    } finally {
      maintenance.active = false;
    }
  });

  it('disaster recovery: a brand-new, empty installation is restored from the archive file alone', async () => {
    const b = await run();
    const productsThen = await count('products');
    // Copy the archive and the files vault somewhere else (like the NAS), then lose everything.
    const usb = join(ROOT, 'usb');
    await fs.cp(join(env().BACKUP_DIR, b.name), join(usb, b.name));
    await fs.cp(join(env().BACKUP_DIR, 'files'), join(usb, 'files'), { recursive: true });
    await fs.rm(join(storage(), image));
    await fs.rm(env().BACKUP_DIR, { recursive: true, force: true });
    await resetDatabase(); // the new machine: migrations only, no users, no backup history
    expect(await count('products')).toBe(0);

    const r = await backups.restoreFile(join(usb, b.name));
    expect(r.ok).toBe(true);
    expect(r.safetyBackup).toBeNull(); // nothing to protect on an empty installation
    expect(r.files.restored).toBe(1);
    expect(await count('products')).toBe(productsThen);
    expect((await fs.readFile(join(storage(), image))).equals(imageBytes)).toBe(true);
    await owner.login(OWNER.username, OWNER.password);
    expect((await owner.get('/ledger/trial-balance')).body.balanced).toBe(true);
    expect((await owner.get('/audit-logs/verify')).body.brokenAtId).toBeNull();
    expect(await prisma.auditLog.findFirst({ where: { action: 'backup.restore' }, orderBy: { id: 'desc' } })).toMatchObject({ after: expect.objectContaining({ via: 'cli' }) });
    // A wrong passphrase or a different version is refused without touching anything.
    process.env.BACKUP_ENCRYPTION_KEY = 'not the right passphrase';
    resetEnvCache();
    await expect(backups.restoreFile(join(usb, b.name))).rejects.toThrow(/مفتاح التشفير غلط/);
    process.env.BACKUP_ENCRYPTION_KEY = 'test-only backup passphrase 2026';
    resetEnvCache();
    expect(await count('products')).toBe(productsThen);
  }, 180_000);

  it('schedule, retention and alerts', async () => {
    const notifications = app.get(NotificationsService);
    // Nothing due right after a backup.
    expect(await backups.tick()).toEqual({ ran: null });
    // Retention: an hourly archive from 3 days ago is not the newest of its day → removed with its copies.
    const old = await run();
    await prisma.backupLog.update({ where: { id: old.id }, data: { kind: 'AUTO', startedAt: new Date(Date.now() - 3 * 86_400_000) } });
    const sameDay = await run();
    await prisma.backupLog.update({ where: { id: sameDay.id }, data: { kind: 'AUTO', startedAt: new Date(Date.now() - 3 * 86_400_000 + 3_600_000) } });
    expect((await backups.prune()).pruned).toBeGreaterThanOrEqual(1);
    const pruned = await prisma.backupLog.findUniqueOrThrow({ where: { id: old.id } });
    expect(pruned.prunedAt).not.toBeNull();
    expect(existsSync(join(env().BACKUP_DIR, old.name))).toBe(false);
    expect(existsSync(join(env().BACKUP_SECONDARY_DIR!, old.name))).toBe(false);
    expect((await prisma.backupLog.findUniqueOrThrow({ where: { id: sameDay.id } })).prunedAt).toBeNull();
    expect((await owner.post(`/backups/${old.id}/verify`)).body.error.code).toBe('BACKUP_UNAVAILABLE');

    // A NAS that is unreachable: the backup still succeeds locally, the copy failure raises an alert.
    process.env.BACKUP_SECONDARY_DIR = join(ROOT, 'main', b64());
    await fs.writeFile(process.env.BACKUP_SECONDARY_DIR, 'not a folder');
    resetEnvCache();
    const noNas = await run();
    expect(noNas.status).toBe('SUCCESS');
    expect(noNas.copies[0]).toMatchObject({ target: 'SECONDARY', ok: false });
    await notifications.scan();
    let open = await prisma.notification.findMany({ where: { type: 'BACKUP_FAILED', resolvedAt: null } });
    expect(open.map((n) => n.dedupeKey)).toEqual(['BACKUP_FAILED:copy']);

    // A failing backup (the backup folder is not usable) → FAILED row and an alert; the scheduler retries later.
    const goodDir = env().BACKUP_DIR;
    process.env.BACKUP_DIR = process.env.BACKUP_SECONDARY_DIR;
    resetEnvCache();
    const failed = await run();
    expect(failed.status).toBe('FAILED');
    expect(failed.error).toBeTruthy();
    await notifications.scan();
    open = await prisma.notification.findMany({ where: { type: 'BACKUP_FAILED', resolvedAt: null } });
    expect(open.map((n) => n.dedupeKey).sort()).toEqual(['BACKUP_FAILED:copy', 'BACKUP_FAILED:failed']);
    expect(await backups.tick()).toEqual({ ran: null }); // backs off for 10 minutes after a failure

    // Fixed → the next backup succeeds and the alerts close themselves.
    process.env.BACKUP_DIR = goodDir;
    process.env.BACKUP_SECONDARY_DIR = join(ROOT, 'nas');
    resetEnvCache();
    await run();
    await notifications.scan();
    expect(await prisma.notification.count({ where: { type: 'BACKUP_FAILED', resolvedAt: null } })).toBe(0);

    // Policy change goes through the audited settings, backup.manage only.
    const p = await owner.put('/backups/policy', { value: { ...(await owner.get('/backups/status')).body.policy, everyMinutes: 30 } });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.value.everyMinutes).toBe(30);
    expect((await owner.put('/backups/policy', { value: { enabled: true } })).status).toBe(422);
  }, 180_000);
});

function b64() {
  return `blocked-${Date.now()}`;
}
