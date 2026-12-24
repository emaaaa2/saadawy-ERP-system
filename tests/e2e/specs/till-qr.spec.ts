import { expect, test } from '@playwright/test';
import { openTill, stockedProduct } from './helpers';

test('make a QR code, put it on the receipt, and the next sale prints it; changing the link changes the code', async ({ page }) => {
  await page.goto('/qr');
  await page.getByRole('button', { name: 'كود جديد' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('الاسم').fill('انستجرام المحل');
  await dialog.getByLabel('الرابط').fill('instagram.com/shop');
  await expect(dialog.locator('[data-qr="https://instagram.com/shop"]')).toBeVisible();
  await dialog.getByRole('button', { name: 'حفظ' }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: 'اطبعه على الفاتورة' }).click();
  await expect(page.getByText('بيتطبع على الفاتورة', { exact: true })).toBeVisible();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'PNG' }).click();
  expect((await download).suggestedFilename()).toBe('انستجرام المحل.png');

  await page.goto('/settings?tab=printing');
  await page.getByLabel('الكلام اللي تحت كود QR').fill('تابعونا');
  await page.getByRole('button', { name: 'حفظ' }).first().click();
  await expect(page.locator('[data-sonner-toast]').first()).toBeVisible();

  const p = await stockedProduct(page, 'صنف الكود', 3, 50);
  await openTill(page);
  const scan = page.getByPlaceholder('الكود أو الباركود (F2)');
  await scan.fill(String(p.code));
  await scan.press('Enter');
  await expect(page.getByText('صنف الكود').first()).toBeVisible();
  await page.keyboard.press('F4');
  await page.getByRole('dialog').getByRole('button', { name: 'تأكيد البيع (Enter)' }).click();
  await expect(page.getByText(/تم البيع/).first()).toBeVisible();
  // On the screen receipt and on the printed one.
  await expect(page.getByRole('dialog').locator('[data-qr="https://instagram.com/shop"]')).toBeVisible();
  const printed = page.locator('#receipt-print-area');
  await expect(printed.locator('[data-qr="https://instagram.com/shop"]')).toHaveCount(1);
  await expect(printed).toContainText('تابعونا');

  await page.goto('/qr');
  await page.getByRole('button', { name: 'تعديل' }).click();
  await page.getByRole('dialog').getByLabel('الرابط').fill('https://facebook.com/shop');
  await page.getByRole('dialog').getByRole('button', { name: 'حفظ' }).click();
  await expect(page.locator('main [data-qr="https://facebook.com/shop"]')).toBeVisible();
});
