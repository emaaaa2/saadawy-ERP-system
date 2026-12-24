import { expect, test } from '@playwright/test';

test('language and theme switch and are remembered after reload', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await page.getByRole('button', { name: 'English' }).click();
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  await page.getByRole('button', { name: 'العربية' }).click();
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');

  const dark = async () => page.evaluate(() => document.documentElement.classList.contains('dark'));
  const before = await dark();
  await page.getByTitle(/الوضع الداكن|الوضع الفاتح/).click();
  expect(await dark()).toBe(!before);
  await page.reload();
  expect(await dark()).toBe(!before);
  await page.getByTitle(/الوضع الداكن|الوضع الفاتح/).click();
});

test('when the server is unreachable the status shows it, and comes back by itself', async ({ page }) => {
  await page.goto('/');
  const pill = page.getByRole('banner').getByText(/الخادم الرئيسي/);
  await expect(pill).toContainText('متصل');
  await page.route('**/api/v1/system/health', (r) => r.abort('connectionrefused'));
  await page.reload();
  await expect(pill).toContainText('غير متصل', { timeout: 30_000 });
  await page.unroute('**/api/v1/system/health');
  await page.reload();
  await expect(pill).toContainText('متصل');
  await expect(pill).not.toContainText('غير متصل');
});

test('every main page opens without an error', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  for (const path of ['/', '/products', '/inventory', '/invoices', '/shifts', '/orders', '/customers', '/suppliers', '/purchases', '/cash', '/expenses', '/ledger', '/employees', '/payroll', '/reports', '/settings', '/qr', '/notifications', '/sync', '/backups', '/users', '/roles', '/audit']) {
    const res = await page.goto(path);
    expect(res?.ok(), path).toBe(true);
    await expect(page.locator('h1').first(), path).toBeVisible();
  }
  expect(errors).toEqual([]);
});
