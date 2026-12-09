/**
 * Off-site cloud copy of the (already encrypted) archives. Any S3-compatible storage works — Cloudflare R2,
 * Backblaze B2, AWS S3, Supabase Storage — configured only in the server's .env. Requests are signed with AWS
 * Signature V4 (path-style URLs, unsigned payload over HTTPS), so no SDK is needed.
 */
import { createHash, createHmac } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import { Readable } from 'node:stream';

export interface CloudStore {
  readonly name: string;
  put(key: string, file: string): Promise<void>;
  /** Size in bytes, or null when the object is missing. */
  head(key: string): Promise<number | null>;
  get(key: string, dest: string): Promise<void>;
  delete(key: string): Promise<void>;
}

const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const sha256hex = (s: string) => createHash('sha256').update(s).digest('hex');
const hmac = (k: Buffer | string, s: string) => createHmac('sha256', k).update(s).digest();

/** AWS Signature V4 headers for one request (exported for the published-example unit test). */
export function signV4(opts: {
  method: string;
  url: URL;
  headers: Record<string, string>;
  region: string;
  accessKey: string;
  secretKey: string;
  payloadHash: string;
  amzDate: string; // YYYYMMDDTHHMMSSZ
  service?: string;
}) {
  const service = opts.service ?? 's3';
  const date = opts.amzDate.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers)) headers[k.toLowerCase()] = v;
  headers.host = opts.url.host;
  headers['x-amz-date'] = opts.amzDate;
  headers['x-amz-content-sha256'] = opts.payloadHash;
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((k) => `${k}:${headers[k].trim().replace(/\s+/g, ' ')}\n`).join('');
  const query = [...opts.url.searchParams.entries()]
    .map(([k, v]) => [enc(k), enc(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const path = opts.url.pathname
    .split('/')
    .map((seg) => enc(decodeURIComponent(seg)))
    .join('/');
  const canonical = [opts.method, path, query, canonicalHeaders, names.join(';'), opts.payloadHash].join('\n');
  const scope = `${date}/${opts.region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', opts.amzDate, scope, sha256hex(canonical)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${opts.secretKey}`, date), opts.region), service), 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(toSign).digest('hex');
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${opts.accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
  delete headers.host;
  return { headers, signature };
}

export class S3Store implements CloudStore {
  readonly name = 's3';
  constructor(
    private readonly endpoint: string,
    private readonly bucket: string,
    private readonly region: string,
    private readonly accessKey: string,
    private readonly secretKey: string,
  ) {}

  private url(key: string) {
    return new URL(`${this.endpoint.replace(/\/$/, '')}/${enc(this.bucket)}/${key.split('/').map(enc).join('/')}`);
  }

  private async send(method: string, key: string, body?: { file: string; size: number }) {
    const url = this.url(key);
    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
    const extra: Record<string, string> = body ? { 'content-length': String(body.size), 'content-type': 'application/octet-stream' } : {};
    const { headers } = signV4({ method, url, headers: extra, region: this.region, accessKey: this.accessKey, secretKey: this.secretKey, payloadHash: 'UNSIGNED-PAYLOAD', amzDate });
    const res = await fetch(url, {
      method,
      headers,
      body: body ? (Readable.toWeb(createReadStream(body.file)) as unknown as BodyInit) : undefined,
      // Node's fetch needs this to stream a request body.
      ...(body ? { duplex: 'half' } : {}),
      signal: AbortSignal.timeout(body ? 60 * 60_000 : 30_000),
    } as RequestInit);
    return res;
  }

  async put(key: string, file: string) {
    const { size } = await fs.stat(file);
    const res = await this.send('PUT', key, { file, size });
    if (!res.ok) throw new Error(`التخزين السحابي رفض الرفع (${res.status}): ${(await res.text()).slice(0, 200)}`);
  }

  async head(key: string) {
    const res = await this.send('HEAD', key);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`التخزين السحابي (${res.status})`);
    return Number(res.headers.get('content-length') ?? 0);
  }

  async get(key: string, dest: string) {
    const res = await this.send('GET', key);
    if (!res.ok || !res.body) throw new Error(`التخزين السحابي رفض التحميل (${res.status})`);
    await fs.writeFile(dest, Readable.fromWeb(res.body as never));
  }

  async delete(key: string) {
    const res = await this.send('DELETE', key);
    if (!res.ok && res.status !== 404) throw new Error(`التخزين السحابي رفض الحذف (${res.status})`);
  }
}

/** Cloud stand-in for tests and demos: a plain folder. */
export class FolderCloud implements CloudStore {
  readonly name = 'folder';
  failWith: string | null = null;
  constructor(readonly root: string) {}
  private path(key: string) {
    return `${this.root}/${key}`;
  }
  private guard() {
    if (this.failWith) throw new Error(this.failWith);
  }
  async put(key: string, file: string) {
    this.guard();
    const dest = this.path(key);
    await fs.mkdir(dest.slice(0, dest.lastIndexOf('/')), { recursive: true });
    await fs.copyFile(file, dest);
  }
  async head(key: string) {
    this.guard();
    try {
      return (await fs.stat(this.path(key))).size;
    } catch {
      return null;
    }
  }
  async get(key: string, dest: string) {
    this.guard();
    await fs.copyFile(this.path(key), dest);
  }
  async delete(key: string) {
    this.guard();
    await fs.rm(this.path(key), { force: true });
  }
}
