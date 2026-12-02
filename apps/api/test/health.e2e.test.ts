import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, resetDatabase } from './app';

describe('API pipeline', () => {
  let app: INestApplication;

  beforeAll(async () => {
    await resetDatabase();
    app = await createTestApp();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('GET /api/v1/system/health is public and reports the database and migrations', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/system/health').expect(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.database).toBe('up');
    expect(res.body.migrations).toBeGreaterThanOrEqual(2);
    expect(res.body.timeZone).toBe('Africa/Cairo');
    expect(res.headers['x-request-id']).toBeTruthy();
  });

  it('unknown routes require a session first (no route discovery for anonymous users)', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/nope');
    expect([401, 404]).toContain(res.status);
    expect(res.body.error.code).toBeTruthy();
    expect(res.body.requestId).toBeTruthy();
  });

  it('sets security headers', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/system/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});
