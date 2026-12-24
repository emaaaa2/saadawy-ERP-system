import { expect, test } from '@playwright/test';
import { OWNER_STATE } from '../playwright.config';
import { OWNER } from './helpers';

// First run of a brand-new installation: the wizard, then signing in. Saves the signed-in state for the other tests.
test('first-time setup wizard creates the company, branch and admin, then signs in', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('إعداد النظام لأول مرة')).toBeVisible();
  await page.getByLabel('اسم الشركة (عربي)').fill('سعداوي');
  await page.getByLabel('اسم الفرع').fill('الفرع الرئيسي');
  await page.getByLabel('الاسم', { exact: true }).fill('المالك');
  await page.getByLabel('اسم المستخدم').fill(OWNER.username);
  await page.getByLabel('كلمة المرور', { exact: true }).fill(OWNER.password);
  await page.getByLabel('تأكيد كلمة المرور').fill(OWNER.password);
  await page.getByRole('button', { name: 'إنهاء الإعداد' }).click();
  await expect(page.getByRole('link', { name: 'إضافة فاتورة POS' })).toBeVisible();
  await expect(page.getByText('إعداد النظام لأول مرة')).toHaveCount(0);
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ar');

  // The wizard cannot be run twice.
  const again = await page.request.post('/api/v1/setup', { data: { companyNameAr: 'x', branchNameAr: 'y', admin: { username: 'evil', displayName: 'e', password: 'Evil12345678' } } });
  expect(again.status()).toBeGreaterThanOrEqual(400);

  // Signed out: the login page, a wrong password is refused with a visible message, the right one works.
  await page.context().clearCookies();
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'دخول' })).toBeVisible();
  await page.getByLabel('اسم المستخدم').fill(OWNER.username);
  await page.getByLabel('كلمة المرور').fill('wrong-password');
  await page.getByRole('button', { name: 'دخول' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await page.getByLabel('كلمة المرور').fill(OWNER.password);
  await page.getByRole('button', { name: 'دخول' }).click();
  await expect(page.getByRole('link', { name: 'إضافة فاتورة POS' })).toBeVisible();
  await page.context().storageState({ path: OWNER_STATE });
});
