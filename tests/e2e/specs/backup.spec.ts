import { expect, test } from '@playwright/test';

test('take a backup and run a restore test from the backups screen', async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto('/backups');
  await page.getByRole('button', { name: 'خد نسخة دلوقتي' }).click();
  const row = page.locator('table tbody tr').first();
  // Ours, not an automatic backup that happened to be listed already.
  await expect(row).toContainText('يدوية', { timeout: 90_000 });
  await expect(row).toContainText('ناجحة', { timeout: 90_000 });
  await expect(row).toContainText('جهاز تاني / NAS');
  await row.getByRole('button', { name: 'اختبر الاستعادة' }).click();
  await expect(row).toContainText('متجربة', { timeout: 120_000 });
  await expect(page.getByText('نجح').first()).toBeVisible();
});
