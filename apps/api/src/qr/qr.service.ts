import { randomInt } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Injectable, Param, Post, Put, Req, Res } from '@nestjs/common';
import type { QrLink } from '@prisma/client';
import type { Response } from 'express';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service';
import { AppRequest } from '../auth/auth.types';
import { auditCtx, Public, RequirePermission } from '../auth/decorators';
import { AppError } from '../common/errors';
import { conflict, notFound, parse, uuid } from '../common/validation';
import { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';

/** A web address as people type it: https:// is added when missing. Long ones make a code too dense to print. */
const webUrl = z
  .string()
  .trim()
  .min(1, 'اكتب الرابط')
  .max(400, 'الرابط طويل جدًا')
  .transform((v, ctx) => {
    try {
      const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(v) && !/^[^/]+:\d+(\/|$)/.test(v) ? v : `https://${v}`);
      if ((u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password && u.hostname.includes('.')) return u.toString();
    } catch {
      // reported below
    }
    ctx.addIssue({ code: 'custom', message: 'الرابط مش صحيح' });
    return z.NEVER;
  });
const linkSchema = z.object({ name: z.string().trim().min(1, 'اكتب اسم للكود').max(80), targetUrl: webUrl });
const baseSchema = z.object({ baseUrl: z.union([z.literal(''), webUrl]) });

export interface ProbeResult {
  ok: boolean;
  /** PRIVATE: only works inside the shop · UNREACHABLE: no answer · STATUS: answered with an error · WRONG_TARGET: leads elsewhere. */
  problem: 'PRIVATE' | 'UNREACHABLE' | 'STATUS' | 'WRONG_TARGET' | null;
  status: number | null;
  finalUrl: string;
}

const LOCAL = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]] as const) LOCAL.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) LOCAL.addSubnet(net, bits, 'ipv6');

/** Addresses a customer's phone cannot reach (and this server must not be used to probe). */
export function isLocalAddress(ip: string) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  const plain = mapped ?? ip;
  return LOCAL.check(plain, isIP(plain) === 6 ? 'ipv6' : 'ipv4');
}

/**
 * QR codes for the receipt and anything else the shop prints. The shop's server is on the local network, so customers'
 * phones cannot use it as the redirect: `qr.redirectBase` names a public address that forwards <base>/<slug> (this
 * server's own /api/v1/q when published, or the website). It is accepted only once it is seen working. Until then a
 * code carries the final address itself, so it always opens; it still follows the link on every new print.
 */
@Injectable()
export class QrService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
  ) {}

  // Replaced in tests, which have no internet.
  fetcher: (url: string, init: RequestInit) => Promise<globalThis.Response> = (url, init) => fetch(url, init);
  resolve: (host: string) => Promise<string[]> = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

  private printUrl(base: string, link: Pick<QrLink, 'slug' | 'targetUrl'>) {
    return base ? `${base.replace(/\/+$/, '')}/${link.slug}` : link.targetUrl;
  }

  async list() {
    const [links, baseUrl, receipt] = await Promise.all([this.prisma.qrLink.findMany({ orderBy: { createdAt: 'asc' } }), this.settings.get('qr.redirectBase'), this.settings.get('printing.receipt')]);
    return { baseUrl, items: links.map((l) => ({ id: l.id, slug: l.slug, name: l.name, targetUrl: l.targetUrl, updatedAt: l.updatedAt, printUrl: this.printUrl(baseUrl, l), onReceipt: l.id === receipt.qrLinkId })) };
  }

  /** What the receipt's code says; null when no code is chosen. Any signed-in user prints receipts. */
  async receipt() {
    const { qrLinkId } = await this.settings.get('printing.receipt');
    const link = qrLinkId ? await this.prisma.qrLink.findUnique({ where: { id: qrLinkId } }) : null;
    return { url: link ? this.printUrl(await this.settings.get('qr.redirectBase'), link) : null };
  }

  async create(body: unknown, req: AppRequest) {
    const input = parse(linkSchema, body);
    // No look-alike characters; a slug is random and never reused, because it may already be on paper.
    const slug = Array.from({ length: 7 }, () => 'abcdefghjkmnpqrstuvwxyz23456789'[randomInt(31)]).join('');
    return this.prisma.$transaction(async (tx) => {
      const link = await tx.qrLink.create({ data: { ...input, slug, createdById: req.user!.id } });
      await this.audit.record(tx, auditCtx(req), { action: 'qr.create', entityType: 'QrLink', entityId: link.id, after: { ...input, slug } });
      return link;
    });
  }

  async update(id: string, body: unknown, req: AppRequest) {
    const input = parse(linkSchema, body);
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.qrLink.findUnique({ where: { id } });
      if (!before) throw notFound('الكود');
      const link = await tx.qrLink.update({ where: { id }, data: input });
      await this.audit.record(tx, auditCtx(req), { action: 'qr.update', entityType: 'QrLink', entityId: id, before: { name: before.name, targetUrl: before.targetUrl }, after: input });
      return link;
    });
  }

  async remove(id: string, req: AppRequest) {
    if ((await this.settings.get('printing.receipt')).qrLinkId === id) throw conflict('QR_ON_RECEIPT', 'الكود ده بيتطبع على الفاتورة — شيله من الفاتورة الأول');
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.qrLink.findUnique({ where: { id } });
      if (!before) throw notFound('الكود');
      await tx.qrLink.delete({ where: { id } });
      await this.audit.record(tx, auditCtx(req), { action: 'qr.delete', entityType: 'QrLink', entityId: id, before: { name: before.name, targetUrl: before.targetUrl, slug: before.slug } });
      return { ok: true };
    });
  }

  /** Where a scan of this slug goes (public). */
  async target(slug: string) {
    return (await this.prisma.qrLink.findUnique({ where: { slug: slug.toLowerCase().slice(0, 20) }, select: { targetUrl: true } }))?.targetUrl ?? null;
  }

  /** Opens an address the way a phone would, following redirects; with `through`, it must pass by that address. */
  async probe(url: string, through?: string): Promise<ProbeResult> {
    let at = url;
    let passed = !through || url === through;
    let status: number | null = null;
    try {
      for (let hop = 0; hop < 6; hop++) {
        const host = new URL(at).hostname.replace(/^\[|\]$/g, '');
        const addresses = isIP(host) ? [host] : await this.resolve(host);
        if (!addresses.length || addresses.some(isLocalAddress)) return { ok: false, problem: 'PRIVATE', status: null, finalUrl: at };
        const res = await this.fetcher(at, { redirect: 'manual', signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'Mozilla/5.0 (link check)' } });
        await res.body?.cancel();
        status = res.status;
        const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
        if (!next) {
          const ok = res.status < 400;
          return passed ? { ok, problem: ok ? null : 'STATUS', status, finalUrl: at } : { ok: false, problem: ok ? 'WRONG_TARGET' : 'STATUS', status, finalUrl: at };
        }
        const to = new URL(next, at);
        if (to.protocol !== 'https:' && to.protocol !== 'http:') break;
        at = to.toString();
        // Reaching the link's own address is what the redirect is for; the site's own answer is checked separately.
        if (at === through) passed = true;
      }
    } catch {
      return { ok: false, problem: 'UNREACHABLE', status: null, finalUrl: at };
    }
    return { ok: false, problem: 'STATUS', status, finalUrl: at };
  }

  test(body: unknown) {
    return this.probe(parse(z.object({ url: webUrl }), body).url);
  }

  /** Tests a saved code exactly as printed. */
  async testLink(id: string) {
    const link = await this.prisma.qrLink.findUnique({ where: { id } });
    if (!link) throw notFound('الكود');
    return this.probe(this.printUrl(await this.settings.get('qr.redirectBase'), link), link.targetUrl);
  }

  /** The public redirect address. Refused unless a real code passes through it, so receipts never carry a dead code. */
  async setBase(body: unknown, req: AppRequest) {
    const input = parse(baseSchema, body);
    const baseUrl = input.baseUrl.replace(/\/+$/, '');
    if (baseUrl) {
      const link = await this.prisma.qrLink.findFirst({ orderBy: { createdAt: 'asc' } });
      if (!link) throw conflict('QR_NO_LINK', 'اعمل كود واحد الأول عشان نجرب عليه الرابط الوسيط');
      const r = await this.probe(this.printUrl(baseUrl, link), link.targetUrl);
      // The redirect itself worked if we got to the target, whatever the target site answers to a robot.
      const works = r.ok || (r.problem === 'STATUS' && r.finalUrl === link.targetUrl);
      if (!works) throw new AppError('QR_BASE_NOT_WORKING', 'الرابط الوسيط مش بيوصّل للرابط النهائي، فما اتحفظش', HttpStatus.UNPROCESSABLE_ENTITY, { ...r });
    }
    await this.settings.set('qr.redirectBase', baseUrl, auditCtx(req));
    return { baseUrl };
  }
}

@Controller('qr-links')
export class QrLinksController {
  constructor(private readonly qr: QrService) {}

  @Get()
  @RequirePermission('settings.manage')
  list() {
    return this.qr.list();
  }

  @Get('receipt')
  receipt() {
    return this.qr.receipt();
  }

  @Post('test')
  @HttpCode(200)
  @RequirePermission('settings.manage')
  test(@Body() body: unknown) {
    return this.qr.test(body);
  }

  @Put('base')
  @RequirePermission('settings.manage')
  base(@Body() body: unknown, @Req() req: AppRequest) {
    return this.qr.setBase(body, req);
  }

  @Post()
  @RequirePermission('settings.manage')
  create(@Body() body: unknown, @Req() req: AppRequest) {
    return this.qr.create(body, req);
  }

  @Put(':id')
  @RequirePermission('settings.manage')
  update(@Param('id') id: string, @Body() body: unknown, @Req() req: AppRequest) {
    return this.qr.update(parse(uuid, id), body, req);
  }

  @Post(':id/test')
  @HttpCode(200)
  @RequirePermission('settings.manage')
  testLink(@Param('id') id: string) {
    return this.qr.testLink(parse(uuid, id));
  }

  @Delete(':id')
  @RequirePermission('settings.manage')
  remove(@Param('id') id: string, @Req() req: AppRequest) {
    return this.qr.remove(parse(uuid, id), req);
  }
}

/** The redirect itself: what a customer's phone opens. No session, never cached (the target may change). */
@Controller('q')
@Public()
export class QrRedirectController {
  constructor(private readonly qr: QrService) {}

  @Get(':slug')
  async go(@Param('slug') slug: string, @Res() res: Response) {
    const target = await this.qr.target(slug);
    res.setHeader('Cache-Control', 'no-store');
    if (target) res.redirect(302, target);
    else res.status(404).type('text/plain; charset=utf-8').send('الرابط ده مش موجود');
  }
}
