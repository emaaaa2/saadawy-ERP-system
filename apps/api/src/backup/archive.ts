/**
 * Backup archive format (phase 17).
 *
 *   "SAADAWYBK1" (10 bytes) | salt (16) | iv (12) | AES-256-GCM ciphertext … | auth tag (16)
 *
 * The key is derived from BACKUP_ENCRYPTION_KEY with scrypt and the file's own salt, so the passphrase never sits in
 * the file and a wrong passphrase or a single flipped byte fails the tag check. The plaintext of a database archive is
 *
 *   manifest length (uint32 BE) | manifest JSON | pg_dump custom-format bytes
 *
 * so the manifest (row counts, migration, file list) travels sealed with the data it describes. Stored files (product
 * images, receipts) are kept in a separate encrypted "vault" with one file per upload — see vault.ts.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from 'node:crypto';
import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MAGIC = Buffer.from('SAADAWYBK1');
const SALT = 16;
const IV = 12;
const TAG = 16;
export const HEADER_BYTES = MAGIC.length + SALT + IV;

/** Wrong passphrase, or the file was changed/damaged after it was written. */
export class ArchiveIntegrityError extends Error {}

const keyCache = new Map<string, Promise<Buffer>>();

/** scrypt (N = 2^15) — slow on purpose; cached per salt so the vault (one salt) derives its key once. */
export function deriveKey(passphrase: string, salt: Buffer): Promise<Buffer> {
  const id = `${createHash('sha256').update(passphrase).digest('hex')}:${salt.toString('hex')}`;
  let k = keyCache.get(id);
  if (!k) {
    k = new Promise<Buffer>((res, rej) => scrypt(passphrase, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 96 * 1024 * 1024 }, (e, key) => (e ? rej(e) : res(key))));
    keyCache.set(id, k);
  }
  return k;
}

/** sha256 + byte count of whatever flows through (used on the encrypted output). */
class Digest extends Transform {
  readonly hash = createHash('sha256');
  size = 0;
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: () => void) {
    this.hash.update(chunk);
    this.size += chunk.length;
    this.push(chunk);
    cb();
  }
}

/** Encrypts `source` into `dest` (written to dest + '.part' then renamed, so a crash never leaves a half file). */
export async function encryptToFile(source: Readable, dest: string, passphrase: string, salt: Buffer = randomBytes(SALT)) {
  const iv = randomBytes(IV);
  const key = await deriveKey(passphrase, salt);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const digest = new Digest();
  const part = `${dest}.part`;
  const out = createWriteStream(part);
  const header = Buffer.concat([MAGIC, salt, iv]);
  digest.write(header);
  async function* body() {
    source.on('error', (e) => cipher.destroy(e));
    for await (const chunk of source.pipe(cipher)) yield chunk as Buffer;
    yield cipher.getAuthTag();
  }
  try {
    await pipeline(Readable.from(body()), digest, out);
  } catch (e) {
    await fs.rm(part, { force: true });
    throw e;
  }
  await fs.rename(part, dest);
  return { sha256: digest.hash.digest('hex'), size: digest.size };
}

/** Decrypting stream of an archive. The tag is checked at the end: consumers must treat output as untrusted until the stream finishes without error. */
export async function decryptStream(path: string, passphrase: string): Promise<Readable> {
  const fh = await fs.open(path, 'r');
  let header: Buffer;
  let tag: Buffer;
  let size: number;
  try {
    size = (await fh.stat()).size;
    if (size < HEADER_BYTES + TAG) throw new ArchiveIntegrityError('الملف ناقص أو تالف');
    header = Buffer.alloc(HEADER_BYTES);
    await fh.read(header, 0, HEADER_BYTES, 0);
    tag = Buffer.alloc(TAG);
    await fh.read(tag, 0, TAG, size - TAG);
  } finally {
    await fh.close();
  }
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new ArchiveIntegrityError('الملف مش نسخة احتياطية من النظام');
  const salt = header.subarray(MAGIC.length, MAGIC.length + SALT);
  const iv = header.subarray(MAGIC.length + SALT);
  const key = await deriveKey(passphrase, salt);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const raw = size - TAG - 1 >= HEADER_BYTES ? createReadStream(path, { start: HEADER_BYTES, end: size - TAG - 1 }) : Readable.from([]);
  const out = new Transform({
    transform(chunk, _e, cb) {
      cb(null, chunk);
    },
  });
  raw.on('error', (e: Error) => out.destroy(e));
  decipher.on('error', () => out.destroy(new ArchiveIntegrityError('مفتاح التشفير غلط أو الملف اتعدل/اتلف بعد ما اتعمل')));
  raw.pipe(decipher).pipe(out);
  return out;
}

export async function decryptToFile(path: string, dest: string, passphrase: string) {
  const part = `${dest}.part`;
  try {
    await pipeline(await decryptStream(path, passphrase), createWriteStream(part));
  } catch (e) {
    await fs.rm(part, { force: true });
    throw e;
  }
  await fs.rename(part, dest);
}

export async function sha256File(path: string) {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest('hex');
}

// ───────────────────────── database archive ─────────────────────────

export async function sealDatabaseArchive(manifest: object, dumpPath: string, dest: string, passphrase: string) {
  const json = Buffer.from(JSON.stringify(manifest), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(json.length);
  async function* plain() {
    yield len;
    yield json;
    for await (const chunk of createReadStream(dumpPath)) yield chunk as Buffer;
  }
  return encryptToFile(Readable.from(plain()), dest, passphrase);
}

/**
 * Decrypts a database archive: returns the sealed manifest and writes the dump to `dumpOut`. Throws
 * ArchiveIntegrityError (and leaves no dump behind) if the passphrase is wrong or the file was altered.
 */
export async function openDatabaseArchive<M = unknown>(path: string, passphrase: string, dumpOut: string): Promise<M> {
  const stream = await decryptStream(path, passphrase);
  let head = Buffer.alloc(0);
  let manifestLen = -1;
  let manifest: M | undefined;
  const part = `${dumpOut}.part`;
  const out = createWriteStream(part);
  const split = new Transform({
    transform(chunk: Buffer, _e, cb) {
      if (manifest !== undefined) return cb(null, chunk);
      head = Buffer.concat([head, chunk]);
      if (manifestLen < 0 && head.length >= 4) manifestLen = head.readUInt32BE(0);
      if (manifestLen >= 0 && head.length >= 4 + manifestLen) {
        try {
          manifest = JSON.parse(head.subarray(4, 4 + manifestLen).toString('utf8')) as M;
        } catch {
          return cb(new ArchiveIntegrityError('بيانات النسخة غير مفهومة'));
        }
        const rest = head.subarray(4 + manifestLen);
        head = Buffer.alloc(0);
        return cb(null, rest);
      }
      cb();
    },
  });
  try {
    await pipeline(stream, split, out);
    if (manifest === undefined) throw new ArchiveIntegrityError('النسخة ناقصة');
  } catch (e) {
    await fs.rm(part, { force: true });
    throw e;
  }
  await fs.rename(part, dumpOut);
  return manifest;
}
