import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service';
import { Client, createTestApp, resetDatabase, setupOwner } from './app';

/**
 * Daily-work gaps (after stage 20): cashier devices managed outside the till, a login linked to its employee, and the
 * salesperson chosen at the till (commission) — validated on the server, shown on the invoice.
 */
describe('daily-work gaps', () => {
  let app: INestApplication;
  let owner: Client;
  let prisma: PrismaService;
  let branchId: string;
  let deviceId: string;
  let cash: string;
  let variantId: string;
  const emp: Record<string, string> = {};

  const sell = (salespersonId?: string | null, as: Client = owner) =>
    as
      .post('/pos/invoices', { lines: [{ variantId, quantity: 1 }], payments: [{ methodId: cash, amount: '100.00' }], ...(salespersonId !== undefined ? { salespersonId } : {}) })
      .set('X-Device-Id', deviceId)
      .set('Idempotency-Key', randomUUID());

  beforeAll(async () => {
    await resetDatabase();
    app = await createTestApp();
    prisma = app.get(PrismaService);
    const s = await setupOwner(app);
    owner = s.client;
    branchId = s.branchId;
    for (const [k, name] of [
      ['ahmed', 'أحمد علي'],
      ['mona', 'منى سمير'],
      ['old', 'موظف قديم'],
    ] as const) {
      const r = await owner.post('/employees', { name, branchId, hireDate: '2026-01-10', baseSalary: '5000' });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      emp[k] = r.body.id;
    }
    // The employee form sends the whole record.
    expect((await owner.patch(`/employees/${emp.old}`, { name: 'موظف قديم', branchId, hireDate: '2026-01-10', baseSalary: '5000', status: 'TERMINATED' })).status).toBe(200);
    const p = await owner.post('/products', { nameAr: 'كريم', purchaseCost: '40', salePrice: '100', variants: [{ openingStock: [{ quantity: 50 }] }] });
    variantId = p.body.variants[0].id;
    cash = (await owner.get('/pos/payment-methods')).body.find((m: { kind: string }) => m.kind === 'CASH').id;
    deviceId = (await owner.post('/devices', { code: 'C1', name: 'كاشير 1' })).body.id;
  });
  afterAll(async () => {
    await app?.close();
  });

  it('cashier devices: rename, cannot stop one with an open shift, stop after closing, a stopped device cannot sell', async () => {
    const r = await owner.patch(`/devices/${deviceId}`, { name: 'كاشير الباب' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.name).toBe('كاشير الباب');
    const shift = await owner.post('/shifts/open', { countedCash: '0' }).set('X-Device-Id', deviceId);
    expect(shift.status).toBe(201);
    const blocked = await owner.patch(`/devices/${deviceId}`, { status: 'INACTIVE' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('SHIFT_OPEN');
    expect((await owner.post(`/shifts/${shift.body.id}/close`, { countedCash: '0' })).status).toBe(200);
    expect((await owner.patch(`/devices/${deviceId}`, { status: 'INACTIVE' })).status).toBe(200);
    const refused = await owner.post('/shifts/open', { countedCash: '0' }).set('X-Device-Id', deviceId);
    expect(refused.body.error.code).toBe('DEVICE_REQUIRED');
    expect((await owner.patch(`/devices/${deviceId}`, { status: 'ACTIVE' })).status).toBe(200);
    expect((await owner.post('/shifts/open', { countedCash: '0' }).set('X-Device-Id', deviceId)).status).toBe(201);
    // Audited: rename, stop, start (the refused stop changed nothing and is not recorded).
    expect(await prisma.auditLog.count({ where: { action: 'device.update', entityId: deviceId } })).toBe(3);
  });

  it('a login is linked to one current employee, and an employee to one login', async () => {
    const roles = (await owner.get('/roles')).body as { id: string; key: string }[];
    const cashierRole = roles.find((r) => r.key === 'CASHIER')!.id;
    const options = (await owner.get('/users/employee-options')).body as { id: string; linkedUser: unknown }[];
    expect(options.map((o) => o.id).sort()).toEqual([emp.ahmed, emp.mona].sort()); // the terminated one is not offered
    expect(JSON.stringify(options)).not.toMatch(/salary|baseSalary/i);

    const u = await owner.post('/users', { username: 'ahmed', displayName: 'أحمد', password: 'Temp1234pass', roleIds: [cashierRole], branchIds: [branchId], employeeId: emp.ahmed });
    expect(u.status, JSON.stringify(u.body)).toBe(201);
    expect(u.body.employee).toMatchObject({ id: emp.ahmed, name: 'أحمد علي' });
    // Same employee on a second login → refused.
    const dup = await owner.post('/users', { username: 'ahmed2', displayName: 'أحمد ٢', password: 'Temp1234pass', roleIds: [cashierRole], branchIds: [branchId], employeeId: emp.ahmed });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('EMPLOYEE_LINKED');
    // A terminated employee cannot be linked.
    const gone = await owner.patch(`/users/${u.body.id}`, { employeeId: emp.old });
    expect(gone.status).toBe(422);
    // Relink and unlink; other fields untouched.
    expect((await owner.patch(`/users/${u.body.id}`, { employeeId: emp.mona })).body.employee.id).toBe(emp.mona);
    const unlinked = await owner.patch(`/users/${u.body.id}`, { employeeId: null });
    expect(unlinked.body.employee).toBeNull();
    expect(unlinked.body.roles.map((r: { key: string }) => r.key)).toEqual(['CASHIER']);
    expect((await owner.patch(`/users/${u.body.id}`, { employeeId: emp.ahmed })).body.employee.id).toBe(emp.ahmed);
    expect((await owner.get('/users/employee-options')).body.find((o: { id: string }) => o.id === emp.ahmed).linkedUser.username).toBe('ahmed');
  });

  it('salesperson at the till: active employee of the branch only, defaults to the linked employee, shown on the invoice', async () => {
    const people = (await owner.get('/pos/salespeople').set('X-Device-Id', deviceId)).body as { id: string; name: string }[];
    expect(people.map((p) => p.name).sort()).toEqual(['أحمد علي', 'منى سمير'].sort());
    expect(JSON.stringify(people)).not.toMatch(/salary/i);

    const chosen = await sell(emp.mona);
    expect(chosen.status, JSON.stringify(chosen.body)).toBe(201);
    expect(chosen.body.salespersonId).toBe(emp.mona);
    expect(chosen.body.salespersonName).toBe('منى سمير');

    for (const bad of [emp.old, randomUUID()]) {
      const r = await sell(bad);
      expect(r.status).toBe(422);
      expect(r.body.error.code).toBe('SALESPERSON_INVALID');
    }
    // An employee of another branch.
    const other = await prisma.branch.create({ data: { code: '02', nameAr: 'فرع تاني' } });
    const outsider = await prisma.employee.create({ data: { code: 99, name: 'موظف فرع تاني', branchId: other.id, hireDate: new Date('2026-01-01'), baseSalary: 1000 } });
    expect((await sell(outsider.id)).body.error.code).toBe('SALESPERSON_INVALID');

    // No choice → the employee linked to the cashier's login (ahmed, linked in the previous test).
    const cashier = new Client(app);
    await cashier.login('ahmed', 'Temp1234pass');
    await cashier.post('/auth/change-password', { currentPassword: 'Temp1234pass', newPassword: 'Final5678pass' });
    await cashier.login('ahmed', 'Final5678pass');
    await owner.post(`/shifts/${(await owner.get('/shifts/current').set('X-Device-Id', deviceId)).body.shift.id}/close`, { countedCash: '100' });
    expect((await cashier.post('/shifts/open', { countedCash: '100' }).set('X-Device-Id', deviceId)).status).toBe(201);
    const byDefault = await sell(undefined, cashier);
    expect(byDefault.status, JSON.stringify(byDefault.body)).toBe(201);
    expect(byDefault.body.salespersonName).toBe('أحمد علي');
    // The cashier can list salespeople but not employees.
    expect((await cashier.get('/pos/salespeople').set('X-Device-Id', deviceId)).status).toBe(200);
    expect((await cashier.get('/employees')).status).toBe(403);
  });
});
