import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ArchiveIntegrityError, openDatabaseArchive, sealDatabaseArchive } from './archive';
import { signV4 } from './cloud';
import { dayAndWeek, pickToPrune, type RetentionRow } from './retention';

describe('backup archive format', () => {
  it('round-trips, hides the content, and rejects a wrong key or a changed byte', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'sdbk-'));
    const dump = join(dir, 'db.dump');
    const payload = Buffer.concat([Buffer.from('PGDMP سيروم فيتامين سي '), randomBytes(300_000)]);
    await fs.writeFile(dump, payload);
    const archive = join(dir, 'a.sdbk');
    const sealed = await sealDatabaseArchive({ hello: 'عالم', n: 3 }, dump, archive, 'correct horse battery staple');
    const bytes = await fs.readFile(archive);
    expect(sealed.size).toBe(bytes.length);
    expect(bytes.includes(Buffer.from('PGDMP'))).toBe(false);
    expect(bytes.includes(Buffer.from('سيروم'))).toBe(false);

    const out = join(dir, 'out.dump');
    expect(await openDatabaseArchive(archive, 'correct horse battery staple', out)).toEqual({ hello: 'عالم', n: 3 });
    expect((await fs.readFile(out)).equals(payload)).toBe(true);

    await fs.rm(out);
    await expect(openDatabaseArchive(archive, 'wrong passphrase!!', out)).rejects.toBeInstanceOf(ArchiveIntegrityError);
    await expect(fs.access(out)).rejects.toThrow();

    bytes[bytes.length >> 1] ^= 0x01;
    await fs.writeFile(archive, bytes);
    await expect(openDatabaseArchive(archive, 'correct horse battery staple', out)).rejects.toBeInstanceOf(ArchiveIntegrityError);
    await fs.rm(dir, { recursive: true, force: true });
  });
});

describe('cloud request signing (AWS Signature V4)', () => {
  it('matches the published S3 example (GET object with Range)', () => {
    const { signature, headers } = signV4({
      method: 'GET',
      url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
      headers: { Range: 'bytes=0-9' },
      region: 'us-east-1',
      accessKey: 'AKIAIOSFODNN7EXAMPLE',
      secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      amzDate: '20130524T000000Z',
    });
    expect(signature).toBe('f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
    expect(headers.authorization).toContain('SignedHeaders=host;range;x-amz-content-sha256;x-amz-date');
  });
});

describe('retention policy', () => {
  const now = new Date('2026-12-05T12:00:00Z');
  const policy = { keepHours: 48, keepDays: 30, keepWeeks: 12, keepManualDays: 90 };
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);
  let n = 0;
  const row = (h: number, kind = 'AUTO', status = 'SUCCESS'): RetentionRow => ({ id: `r${n++}-${h}`, kind, status, startedAt: hoursAgo(h) });

  it('keeps every hourly archive of the last 48 hours, then one per day, then one per week', () => {
    const rows: RetentionRow[] = [];
    for (let h = 0; h < 24 * 200; h++) rows.push(row(h));
    const pruned = new Set(pickToPrune(rows, policy, now));
    const kept = rows.filter((r) => !pruned.has(r.id));
    // All of the last 48 hours.
    expect(kept.filter((r) => now.getTime() - r.startedAt.getTime() <= 48 * 3_600_000)).toHaveLength(49);
    // Older than 48 h but within 30 days: exactly one per Cairo day.
    const daily = kept.filter((r) => {
      const age = now.getTime() - r.startedAt.getTime();
      return age > 48 * 3_600_000 && age <= 30 * 86_400_000;
    });
    expect(new Set(daily.map((r) => dayAndWeek(r.startedAt).day)).size).toBe(daily.length);
    expect(daily.length).toBeGreaterThanOrEqual(27);
    // Older than 30 days: at most one per week, nothing beyond 12 weeks.
    const weekly = kept.filter((r) => now.getTime() - r.startedAt.getTime() > 30 * 86_400_000);
    expect(new Set(weekly.map((r) => dayAndWeek(r.startedAt).week)).size).toBe(weekly.length);
    expect(weekly.every((r) => now.getTime() - r.startedAt.getTime() <= 12 * 7 * 86_400_000)).toBe(true);
    expect(weekly.length).toBeGreaterThanOrEqual(7);
  });

  it('never removes the newest good archive or the newest verified one; manual ones follow their own period', () => {
    const lonely = row(24 * 400);
    const verified = row(24 * 300, 'AUTO', 'VERIFIED');
    const failed = row(1, 'AUTO', 'FAILED');
    const manualOld = row(24 * 100, 'MANUAL');
    const manualNew = row(24 * 10, 'MANUAL');
    // Newest good = manualNew; the old verified one stays; the old auto and the expired manual go.
    expect(pickToPrune([lonely, verified, failed, manualOld, manualNew], policy, now).sort()).toEqual([lonely.id, manualOld.id].sort());
    // Only very old archives left: the newest of them is still kept (never end up with nothing).
    const old1 = row(24 * 400);
    const old2 = row(24 * 500);
    expect(pickToPrune([old1, old2], policy, now)).toEqual([old2.id]);
  });

  it('days follow the shop clock (Cairo), not UTC', () => {
    // 23:30 UTC on 4 Dec is already 5 Dec in Cairo (UTC+2).
    expect(dayAndWeek(new Date('2026-12-04T23:30:00Z')).day).toBe('2026-12-05');
  });
});
