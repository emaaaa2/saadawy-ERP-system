import { expect, test } from '@playwright/test';
import { api } from './helpers';

test('a cashier only sees what the role allows, and the server refuses the rest', async ({ page, browser }) => {
  const roles = await api<{ id: string; key: string }[]>(page, 'GET', '/roles');
  const branches = await api<{ id: string }[]>(page, 'GET', '/branches');
  await api(page, 'POST', '/users', { username: 'e2ecashier', displayName: 'كاشير التجربة', password: 'Temp1234pass', roleIds: [roles.find((r) => r.key === 'CASHIER')!.id], branchIds: [branches[0].id] });

  const ctx = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const cashier = await ctx.newPage();
  await cashier.goto('/login');
  await cashier.getByLabel('اسم المستخدم').fill('e2ecashier');
  await cashier.getByLabel('كلمة المرور').fill('Temp1234pass');
  await cashier.getByRole('button', { name: 'دخول' }).click();
  // Forced password change on first sign-in.
  await expect(cashier.getByLabel('كلمة المرور الحالية')).toBeVisible();
  await cashier.getByLabel('كلمة المرور الحالية').fill('Temp1234pass');
  await cashier.getByLabel('كلمة المرور الجديدة').fill('Final5678pass');
  await cashier.getByLabel('تأكيد كلمة المرور').fill('Final5678pass');
  await cashier.getByRole('button').filter({ hasText: /تغيير|حفظ/ }).first().click();
  await expect(cashier.getByLabel('كلمة المرور الحالية')).toHaveCount(0);

  const nav = cashier.locator('nav, aside').first();
  await expect(nav.getByRole('link', { name: 'إضافة فاتورة POS' })).toBeVisible();
  for (const hidden of ['إعدادات السيستم', 'إضافة مستخدم', 'سجل العمليات', 'نسخة إحتياطية', 'المرتبات']) await expect(nav.getByRole('link', { name: hidden })).toHaveCount(0);
  // Whole sidebar sections with no page the cashier may open are not shown (links inside a closed section are not
  // on the page either, so this is what proves they are hidden).
  for (const section of ['الإعدادات العامة', 'إدارة الموظفين', 'الخزنة والحسابات']) await expect(nav.getByRole('button', { name: section })).toHaveCount(0);
  // "إدارة المستخدمين" holds the cashier's own shift closing (as in the old system), and nothing else for a cashier.
  await nav.getByRole('button', { name: 'إدارة المستخدمين' }).click();
  await expect(nav.getByRole('link', { name: 'تقفيل شيفت المستخدم' })).toBeVisible();
  for (const hidden of ['إضافة مستخدم', 'مجموعات وصلاحيات', 'سجل العمليات']) await expect(nav.getByRole('link', { name: hidden })).toHaveCount(0);
  // Typing the address does not open the page…
  await cashier.goto('/settings');
  await expect(cashier.getByText('الإعدادات', { exact: true })).toHaveCount(0);
  // …and the server refuses the API call itself.
  for (const path of ['/settings', '/backups/status', '/users', '/ledger/trial-balance']) {
    expect((await cashier.request.get(`/api/v1${path}`)).status(), path).toBe(403);
  }
  // No purchase cost in the product data a cashier receives.
  const products = await (await cashier.request.get('/api/v1/products?pageSize=5')).json();
  expect(JSON.stringify(products)).not.toMatch(/"avgCost"|"purchaseCost"/);
  await ctx.close();
});
