/**
 * Encrypted vault of stored files (product images, expense receipts). Uploads never change once written (their names
 * are UUIDs), so each file is encrypted into the vault once instead of into every hourly archive. Each database
 * archive lists the files that existed at that moment; a restore puts back exactly those files.
 *
 *   <BACKUP_DIR>/files/index.json          { salt, entries: { "products/…/….jpg": { size, mtimeMs, cloud? } } }
 *   <BACKUP_DIR>/files/products/…/….jpg.enc
 */
import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync, promises as fs } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { decryptToFile, encryptToFile } from './archive';

export interface VaultEntry {
  size: number;
  mtimeMs: number;
  /** Uploaded to the cloud copy. */
  cloud?: boolean;
}
interface VaultIndex {
  salt: string;
  entries: Record<string, VaultEntry>;
}
export interface FileRef {
  p: string;
  s: number;
}

async function* walk(root: string, dir = root): AsyncGenerator<string> {
  let items: import('node:fs').Dirent[];
  try {
    items = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const it of items) {
    const full = join(dir, it.name);
    if (it.isDirectory()) yield* walk(root, full);
    else if (it.isFile() && !it.name.endsWith('.part') && !it.name.startsWith('.')) yield relative(root, full).split(sep).join('/');
  }
}

export class Vault {
  constructor(
    readonly dir: string,
    private readonly passphrase: string,
  ) {}

  private get indexPath() {
    return join(this.dir, 'index.json');
  }
  path(rel: string, root = this.dir) {
    return join(root, ...rel.split('/')) + '.enc';
  }

  async readIndex(): Promise<VaultIndex> {
    try {
      return JSON.parse(await fs.readFile(this.indexPath, 'utf8')) as VaultIndex;
    } catch {
      return { salt: randomBytes(16).toString('hex'), entries: {} };
    }
  }
  async writeIndex(idx: VaultIndex) {
    await fs.mkdir(this.dir, { recursive: true });
    await fs.writeFile(`${this.indexPath}.part`, JSON.stringify(idx));
    await fs.rename(`${this.indexPath}.part`, this.indexPath);
  }

  /** Encrypts new or changed files from `storageDir` into the vault; returns every file present now. */
  async sync(storageDir: string): Promise<{ files: FileRef[]; added: number }> {
    const idx = await this.readIndex();
    const salt = Buffer.from(idx.salt, 'hex');
    const files: FileRef[] = [];
    let added = 0;
    for await (const rel of walk(storageDir)) {
      const st = await fs.stat(join(storageDir, ...rel.split('/')));
      files.push({ p: rel, s: st.size });
      const known = idx.entries[rel];
      if (known && known.size === st.size && known.mtimeMs === st.mtimeMs && existsSync(this.path(rel))) continue;
      const dest = this.path(rel);
      await fs.mkdir(dirname(dest), { recursive: true });
      await encryptToFile(createReadStream(join(storageDir, ...rel.split('/'))), dest, this.passphrase, salt);
      idx.entries[rel] = { size: st.size, mtimeMs: st.mtimeMs };
      added++;
      if (added % 200 === 0) await this.writeIndex(idx);
    }
    await this.writeIndex(idx);
    return { files, added };
  }

  /** Mirrors vault files that are missing (or a different size) in another folder, e.g. the NAS. */
  async mirrorTo(otherDir: string) {
    let copied = 0;
    for await (const rel of walk(this.dir)) {
      const src = join(this.dir, ...rel.split('/'));
      const dest = join(otherDir, ...rel.split('/'));
      const [a, b] = await Promise.all([fs.stat(src), fs.stat(dest).catch(() => null)]);
      if (b && b.size === a.size && rel !== 'index.json') continue;
      await fs.mkdir(dirname(dest), { recursive: true });
      await fs.copyFile(src, `${dest}.part`);
      await fs.rename(`${dest}.part`, dest);
      copied++;
    }
    return copied;
  }

  /**
   * Puts back the listed files into `storageDir`. A file already there with the same size is left alone. Missing
   * vault files are looked up in the fallback folders (the NAS copy).
   */
  async restore(list: FileRef[], storageDir: string, fallbacks: string[] = []) {
    let restored = 0;
    let unchanged = 0;
    const missing: string[] = [];
    for (const f of list) {
      const dest = join(storageDir, ...f.p.split('/'));
      const st = await fs.stat(dest).catch(() => null);
      if (st && st.size === f.s) {
        unchanged++;
        continue;
      }
      const src = [this.dir, ...fallbacks].map((root) => this.path(f.p, root)).find((p) => existsSync(p));
      if (!src) {
        missing.push(f.p);
        continue;
      }
      await fs.mkdir(dirname(dest), { recursive: true });
      await decryptToFile(src, dest, this.passphrase);
      restored++;
    }
    return { restored, unchanged, missing };
  }

  /** Listed files that the vault (or a fallback copy) cannot provide. */
  async missing(list: FileRef[], fallbacks: string[] = []) {
    return list.filter((f) => ![this.dir, ...fallbacks].some((root) => existsSync(this.path(f.p, root)))).map((f) => f.p);
  }
}
