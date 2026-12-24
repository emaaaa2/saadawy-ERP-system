import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service';
import { passwordProblems, passwordSchema } from '../src/auth/password';
import { Client, createTestApp, resetDatabase } from './app';

/**
 * End-to-end security tests for phase 7 (R22, R29, R30).
 * Runs sequentially against a fresh TEST database: first-run setup → users → permissions → sessions.
 */
describe('authentication & authorisation', () => {
  let app: INestApplication;
  let admin: Client;
  let roleIds: Record<string, string>;
  let branchId: string;

  beforeAll(async () => {
    await resetDatabase();
    app = await createTestApp();
    admin = new Client(app);
  });
  afterAll(async () => {
    await app?.close();
  });

  const createUser = async (username: string, roleKeys: string[], password = 'Temp1234pass') => {
    const res = await admin.post('/users', {
      username,
      displayName: username,
      password,
      roleIds: roleKeys.map((k) => roleIds[k]),
      branchIds: [branchId],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.id as string;
  };

  /** Logs in a freshly created user and completes the forced password change. */
  const activate = async (username: string, finalPassword = 'Final5678pass') => {
    const c = new Client(app);
    expect((await c.login(username, 'Temp1234pass')).status).toBe(200);
    expect((await c.post('/auth/change-password', { currentPassword: 'Temp1234pass', newPassword: finalPassword })).status).toBe(200);
    return c;
  };

  describe('first-run setup', () => {
    it('reports that setup is needed and protects everything else', async () => {
      const s = await request(app.getHttpServer()).get('/api/v1/setup/status').expect(200);
      expect(s.body.needsSetup).toBe(true);
      const me = await request(app.getHttpServer()).get('/api/v1/auth/me').expect(401);
      expect(me.body.error.code).toBe('UNAUTHENTICATED');
    });

    it('rejects a weak admin password', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/setup')
        .send({ companyNameAr: 'سعداوي', branchNameAr: 'الفرع الرئيسي', admin: { username: 'owner', displayName: 'المالك', password: 'abc' } });
      expect(res.status).toBe(422);
      expect(res.body.error.details.fields['admin.password']).toBeTruthy();
    });

    it('accepts an easy password (4+ characters), but never the username itself', () => {
      for (const easy of ['1234', 'mona', 'admin1']) expect([passwordSchema.safeParse(easy).success, passwordProblems(easy, 'admin')]).toEqual([true, null]);
      expect(passwordSchema.safeParse('123').success).toBe(false);
      expect(passwordProblems('Admin', 'admin')).toBeTruthy();
    });

    it('creates the branch, locations and super admin, and signs in', async () => {
      const res = await admin.agent
        .post('/api/v1/setup')
        .send({ companyNameAr: 'سعداوي', branchNameAr: 'الفرع الرئيسي', admin: { username: 'Owner', displayName: 'المالك', password: 'Saadawy2026!' } });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.isSuperAdmin).toBe(true);
      expect(res.body.user.username).toBe('owner');
      expect(res.body.branches).toHaveLength(1);
      const cookies = String(res.headers['set-cookie']);
      expect(cookies).toMatch(/sid=.*HttpOnly/i);
      expect(cookies).toMatch(/SameSite=Strict/i);
      admin.csrf = res.body.csrfToken;
      branchId = res.body.branches[0].id;

      const prisma = app.get(PrismaService);
      expect(await prisma.storageLocation.count({ where: { branchId } })).toBe(3);
      const roles = await prisma.role.findMany();
      roleIds = Object.fromEntries(roles.map((r) => [r.key, r.id]));
      expect(Object.keys(roleIds)).toHaveLength(9);
    });

    it('cannot be run twice', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/v1/setup')
        .send({ companyNameAr: 'x', branchNameAr: 'y', admin: { username: 'evil', displayName: 'evil', password: 'Evil12345678' } });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('SETUP_DONE');
    });
  });

  describe('sessions and CSRF', () => {
    it('rejects state-changing requests without the CSRF token', async () => {
      const res = await admin.agent.post('/api/v1/users').send({});
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('CSRF_INVALID');
    });

    it('unknown usernames and wrong passwords get the same answer', async () => {
      const a = await new Client(app).login('nobody', 'whatever123');
      const b = await new Client(app).login('owner', 'wrong-password1');
      expect(a.status).toBe(401);
      expect(b.status).toBe(401);
      expect(a.body.error.code).toBe(b.body.error.code);
    });
  });

  describe('roles and permissions', () => {
    it('forces a new user to change the password before anything else', async () => {
      await createUser('cashier1', ['CASHIER']);
      const c = new Client(app);
      const login = await c.login('cashier1', 'Temp1234pass');
      expect(login.body.user.mustChangePassword).toBe(true);
      expect((await c.get('/sessions/mine')).status).toBe(200);
      const blocked = await c.get('/users');
      expect(blocked.status).toBe(403);
      expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    });

    it('enforces permissions on the backend', async () => {
      const c = await activate('cashier1');
      const res = await c.get('/users');
      expect(res.status).toBe(403);
      expect(res.body.error.details.missing).toContain('users.manage');
      const me = await c.get('/auth/me');
      expect(me.body.permissions).toContain('sales.invoice.create');
      expect(me.body.permissions).not.toContain('products.view_cost');
    });

    it('applies per-user grants and denies on top of roles', async () => {
      const id = await createUser('cashier2', ['CASHIER']);
      const upd = await admin.patch(`/users/${id}`, {
        permissionOverrides: [
          { key: 'reports.view', granted: true },
          { key: 'sales.discount.apply', granted: false },
        ],
      });
      expect(upd.status, JSON.stringify(upd.body)).toBe(200);
      const c = await activate('cashier2');
      const me = await c.get('/auth/me');
      expect(me.body.permissions).toContain('reports.view');
      expect(me.body.permissions).not.toContain('sales.discount.apply');
    });

    it('prevents privilege escalation by a non-super-admin user manager', async () => {
      const role = await admin.post('/roles', { nameAr: 'مسؤول مستخدمين', nameEn: 'User admin', permissions: ['users.manage'] });
      expect(role.status).toBe(201);
      const id = (await admin.post('/users', {
        username: 'useradmin',
        displayName: 'User admin',
        password: 'Temp1234pass',
        roleIds: [role.body.id],
        branchIds: [branchId],
      })).body.id;
      expect(id).toBeTruthy();
      const ua = await activate('useradmin');
      const escalate = await ua.post('/users', {
        username: 'sneaky',
        displayName: 'sneaky',
        password: 'Temp1234pass',
        roleIds: [roleIds.OWNER],
        branchIds: [branchId],
      });
      expect(escalate.status).toBe(403);
      const toSuper = await ua.post('/users', {
        username: 'sneaky2',
        displayName: 'sneaky2',
        password: 'Temp1234pass',
        roleIds: [roleIds.SUPER_ADMIN],
      });
      expect(toSuper.status).toBe(403);
    });

    it('system roles cannot be deleted and super admin cannot be edited', async () => {
      expect((await admin.delete(`/roles/${roleIds.CASHIER}`)).status).toBe(403);
      expect((await admin.patch(`/roles/${roleIds.SUPER_ADMIN}`, { nameAr: 'x', nameEn: 'x', permissions: [] })).status).toBe(403);
    });

    it('users cannot disable themselves or change their own permissions', async () => {
      const me = await admin.get('/auth/me');
      const id = me.body.user.id;
      expect((await admin.patch(`/users/${id}`, { status: 'INACTIVE' })).status).toBe(403);
      expect((await admin.patch(`/users/${id}`, { roleIds: [roleIds.CASHIER] })).status).toBe(403);
    });
  });

  describe('account protection', () => {
    it('locks the account after 5 wrong passwords and an admin can unlock it', async () => {
      const id = await createUser('locky', ['CASHIER']);
      for (let i = 0; i < 5; i++) expect((await new Client(app).login('locky', 'bad-pass-123')).status).toBe(401);
      const locked = await new Client(app).login('locky', 'Temp1234pass');
      expect(locked.status).toBe(429);
      expect(locked.body.error.code).toBe('ACCOUNT_LOCKED');
      expect((await admin.post(`/users/${id}/unlock`)).status).toBe(200);
      expect((await new Client(app).login('locky', 'Temp1234pass')).status).toBe(200);
    });

    it('revoking a session signs that device out immediately', async () => {
      const c = await activate('locky');
      expect((await c.get('/auth/me')).status).toBe(200);
      const sessions = await c.get('/sessions/mine');
      const current = sessions.body.find((s: { current: boolean }) => s.current);
      expect((await admin.delete(`/sessions/${current.id}`)).status).toBe(200);
      expect((await c.get('/auth/me')).status).toBe(401);
    });

    it('disabling a user ends their sessions and blocks login', async () => {
      const id = await createUser('leaver', ['CASHIER']);
      const c = await activate('leaver');
      expect((await admin.patch(`/users/${id}`, { status: 'INACTIVE' })).status).toBe(200);
      expect((await c.get('/auth/me')).status).toBe(401);
      const again = await new Client(app).login('leaver', 'Final5678pass');
      expect(again.status).toBe(403);
      expect(again.body.error.code).toBe('ACCOUNT_DISABLED');
    });

    it('logout revokes the session', async () => {
      const c = await activate(await createUser('bye', ['CASHIER']).then(() => 'bye'));
      expect((await c.post('/auth/logout')).status).toBe(200);
      expect((await c.get('/auth/me')).status).toBe(401);
    });
  });

  describe('audit log', () => {
    it('records sensitive actions without secrets and keeps an intact hash chain', async () => {
      const logs = await admin.get('/audit-logs?pageSize=200');
      expect(logs.status).toBe(200);
      const actions = logs.body.items.map((i: { action: string }) => i.action);
      for (const a of ['system.setup', 'user.create', 'user.update', 'auth.login', 'auth.account_locked', 'session.revoke', 'role.create']) {
        expect(actions).toContain(a);
      }
      expect(JSON.stringify(logs.body)).not.toMatch(/Temp1234pass|\$argon2/);
      const verify = await admin.get('/audit-logs/verify');
      expect(verify.body.brokenAtId).toBeNull();
      expect(verify.body.checked).toBeGreaterThan(10);
    });

    it('audit rows cannot be modified, even directly in the database', async () => {
      const prisma = app.get(PrismaService);
      await expect(prisma.$executeRawUnsafe(`UPDATE audit_logs SET action = 'x'`)).rejects.toThrow(/append-only/);
    });

    it('cashiers cannot read the audit log', async () => {
      const c = new Client(app);
      await c.login('cashier1', 'Final5678pass');
      expect((await c.get('/audit-logs')).status).toBe(403);
    });
  });
});
