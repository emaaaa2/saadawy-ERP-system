import type { PrismaClient } from '@prisma/client';
import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule, configureApp } from '../src/app';

/**
 * Empties every table of the TEST database (schema and migrations stay). TRUNCATE does not fire the row
 * triggers that make audit/ledger tables append-only, so this only works for test setup, never through the app.
 */
export async function resetDatabase() {
  const { PrismaClient } = await import('@prisma/client');
  const { env } = await import('../src/config/env');
  const url = env().DATABASE_URL;
  if (process.env.NODE_ENV !== 'test' || url !== process.env.TEST_DATABASE_URL) throw new Error('resetDatabase is for the test database only');
  const prisma = new PrismaClient({ datasourceUrl: url });
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`);
  await prisma.$disconnect();
}

export const OWNER = { username: 'owner', password: 'Saadawy2026!' };

/** Runs first-time setup (fresh database) and returns a signed-in super-admin client. */
export async function setupOwner(app: INestApplication) {
  const c = new Client(app);
  const res = await c.agent.post('/api/v1/setup').send({
    companyNameAr: 'سعداوي',
    branchNameAr: 'الفرع الرئيسي',
    admin: { username: OWNER.username, displayName: 'المالك', password: OWNER.password },
  });
  if (res.status !== 201) throw new Error(`setup failed: ${res.status} ${JSON.stringify(res.body)}`);
  c.csrf = res.body.csrfToken;
  return { client: c, branchId: res.body.branches[0].id as string };
}

export async function createTestApp(): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = configureApp(moduleRef.createNestApplication());
  await app.init();
  return app;
}

/** A logged-in browser: keeps cookies and sends the CSRF header on every unsafe request. */
export class Client {
  readonly agent: ReturnType<typeof request.agent>;
  csrf = '';

  constructor(app: INestApplication) {
    this.agent = request.agent(app.getHttpServer());
  }

  get(url: string) {
    return this.agent.get(`/api/v1${url}`);
  }
  post(url: string, body?: object) {
    return this.agent.post(`/api/v1${url}`).set('X-CSRF-Token', this.csrf).send(body ?? {});
  }
  put(url: string, body: object) {
    return this.agent.put(`/api/v1${url}`).set('X-CSRF-Token', this.csrf).send(body);
  }
  patch(url: string, body: object) {
    return this.agent.patch(`/api/v1${url}`).set('X-CSRF-Token', this.csrf).send(body);
  }
  delete(url: string) {
    return this.agent.delete(`/api/v1${url}`).set('X-CSRF-Token', this.csrf);
  }

  async login(username: string, password: string) {
    const res = await this.agent.post('/api/v1/auth/login').send({ username, password });
    if (res.status === 200) this.csrf = res.body.csrfToken;
    return res;
  }
}

/** Makes an invoice look issued `days` ago. The database refuses this normally, so the guard is lifted for this one change. */
export async function backdateInvoice(prisma: PrismaClient, id: string, days: number) {
  await prisma.$transaction([
    prisma.$executeRawUnsafe('ALTER TABLE sales_invoices DISABLE TRIGGER sales_invoices_identity'),
    prisma.salesInvoice.update({ where: { id }, data: { postedAt: new Date(Date.now() - days * 86_400_000) } }),
    prisma.$executeRawUnsafe('ALTER TABLE sales_invoices ENABLE TRIGGER sales_invoices_identity'),
  ]);
}
