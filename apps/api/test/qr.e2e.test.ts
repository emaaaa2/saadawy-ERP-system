import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service';
import { isLocalAddress, QrService } from '../src/qr/qr.service';
import { Client, createTestApp, resetDatabase, setupOwner } from './app';

/** QR codes (owner's spec §5): a fixed printed address, a target that can change, tested before it is relied on. */
describe('qr codes', () => {
  let app: INestApplication;
  let owner: Client;
  let prisma: PrismaService;
  let branchId: string;
  let link: { id: string; slug: string; targetUrl: string };
  /** A pretend internet: address → status, or where it redirects. */
  const web: Record<string, number | string> = { 'https://shop.example.com/': 200, 'https://shop.example.com/new': 200, 'https://gone.example.com/': 404 };
  let redirectsWork = false;

  beforeAll(async () => {
    await resetDatabase();
    app = await createTestApp();
    prisma = app.get(PrismaService);
    ({ client: owner, branchId } = await setupOwner(app));
    const qr = app.get(QrService);
    qr.resolve = async (host) => (host === 'inside.example.com' ? ['192.168.1.100'] : host === 'nowhere.example.com' ? Promise.reject(new Error('ENOTFOUND')) : ['93.184.216.34']);
    qr.fetcher = async (url) => {
      // go.example.com is this very server, published: ask the real redirect route.
      const slug = /^https:\/\/go\.example\.com\/q\/(\w+)$/.exec(url)?.[1];
      if (slug) {
        const r = await new Client(app).get(`/q/${slug}`);
        return redirectsWork ? new Response(null, { status: r.status, headers: r.headers.location ? { location: r.headers.location } : {} }) : new Response('home', { status: 200 });
      }
      const a = web[url] ?? 404;
      return typeof a === 'string' ? new Response(null, { status: 301, headers: { location: a } }) : new Response('x', { status: a });
    };
  });
  afterAll(async () => {
    await app?.close();
  });

  it('makes a code from any web address and forwards a scan of it, without signing in', async () => {
    const r = await owner.post('/qr-links', { name: 'الموقع', targetUrl: 'shop.example.com' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.targetUrl).toBe('https://shop.example.com/');
    link = r.body;
    const scan = await new Client(app).get(`/q/${link.slug}`);
    expect(scan.status).toBe(302);
    expect(scan.headers.location).toBe('https://shop.example.com/');
    expect(scan.headers['cache-control']).toBe('no-store');
    expect((await new Client(app).get('/q/zzzzzzz')).status).toBe(404);
    for (const bad of ['javascript:alert(1)', 'ftp://a.example.com', 'https://u:p@a.example.com', 'مش رابط', '']) expect((await owner.post('/qr-links', { name: 'x', targetUrl: bad })).status, bad).toBe(422);
  });

  it('tests a link before relying on it', async () => {
    const test = async (url: string) => (await owner.post('/qr-links/test', { url })).body;
    web['https://old.example.com/'] = 'https://shop.example.com/';
    web['https://trap.example.com/'] = 'http://127.0.0.1:3000/';
    expect(await test('https://old.example.com')).toMatchObject({ ok: true, finalUrl: 'https://shop.example.com/' });
    expect(await test('https://gone.example.com')).toMatchObject({ ok: false, problem: 'STATUS', status: 404 });
    expect(await test('https://nowhere.example.com')).toMatchObject({ ok: false, problem: 'UNREACHABLE' });
    // Inside the shop's network: a customer's phone cannot open it, and the server does not probe it.
    for (const local of ['http://192.168.1.100:8090/x', 'http://inside.example.com', 'http://trap.example.com']) expect(await test(local.replace('http://trap', 'https://trap')), local).toMatchObject({ ok: false, problem: 'PRIVATE' });
    expect(['10.0.0.5', '127.0.0.1', '::1', 'fe80::1', '::ffff:192.168.0.1', '172.20.1.1'].map(isLocalAddress)).toEqual(Array(6).fill(true));
    expect(['8.8.8.8', '2606:4700::1111', '172.32.0.1'].map(isLocalAddress)).toEqual([false, false, false]);
  });

  it('receipt: carries the final address until a working public redirect is set; then the fixed one', async () => {
    expect((await owner.get('/qr-links/receipt')).body).toEqual({ url: null });
    const settings = (await owner.get('/settings/printing.receipt')).body.value;
    expect(settings).toMatchObject({ qrLinkId: null, qrCaption: '' });
    expect((await owner.put('/settings/printing.receipt', { value: { ...settings, qrLinkId: link.id, qrCaption: 'تابعونا' } })).status).toBe(200);
    expect((await owner.get('/qr-links/receipt')).body.url).toBe('https://shop.example.com/');

    // The address answers, but does not forward: refused, nothing changes on the receipt.
    const refused = await owner.put('/qr-links/base', { baseUrl: 'https://go.example.com/q' });
    expect(refused.status).toBe(422);
    expect(refused.body.error).toMatchObject({ code: 'QR_BASE_NOT_WORKING', details: { problem: 'WRONG_TARGET' } });
    expect((await owner.put('/settings/qr.redirectBase', { value: 'https://bad.example.com' })).status).toBe(422);
    expect((await owner.get('/qr-links/receipt')).body.url).toBe('https://shop.example.com/');

    redirectsWork = true;
    const ok = await owner.put('/qr-links/base', { baseUrl: 'https://go.example.com/q/' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const printed = (await owner.get('/qr-links/receipt')).body.url;
    expect(printed).toBe(`https://go.example.com/q/${link.slug}`);

    // Changing the target later: the printed code stays the same and leads to the new place.
    expect((await owner.put(`/qr-links/${link.id}`, { name: 'العروض', targetUrl: 'https://shop.example.com/new' })).status).toBe(200);
    expect((await owner.get('/qr-links/receipt')).body.url).toBe(printed);
    expect((await owner.post(`/qr-links/${link.id}/test`)).body).toMatchObject({ ok: true, finalUrl: 'https://shop.example.com/new' });
    expect(await prisma.auditLog.count({ where: { action: { in: ['qr.create', 'qr.update'] }, entityId: link.id } })).toBe(2);
  });

  it('the code on the receipt cannot be deleted; others can; only settings managers manage codes', async () => {
    expect((await owner.delete(`/qr-links/${link.id}`)).body.error.code).toBe('QR_ON_RECEIPT');
    const other = (await owner.post('/qr-links', { name: 'مؤقت', targetUrl: 'https://shop.example.com' })).body;
    expect((await owner.delete(`/qr-links/${other.id}`)).status).toBe(200);
    expect((await owner.get('/qr-links')).body.items).toMatchObject([{ id: link.id, onReceipt: true }]);

    const role = await prisma.role.findUniqueOrThrow({ where: { key: 'CASHIER' } });
    await owner.post('/users', { username: 'cashier1', displayName: 'كاشير', password: 'Cashier2026!', roleIds: [role.id], branchIds: [branchId] });
    const cashier = new Client(app);
    await cashier.login('cashier1', 'Cashier2026!');
    await prisma.user.update({ where: { username: 'cashier1' }, data: { mustChangePassword: false } });
    expect((await cashier.get('/qr-links')).status).toBe(403);
    expect((await cashier.post('/qr-links', { name: 'x', targetUrl: 'https://a.example.com' })).status).toBe(403);
    expect((await cashier.get('/qr-links/receipt')).body.url).toContain(link.slug);
  });
});
