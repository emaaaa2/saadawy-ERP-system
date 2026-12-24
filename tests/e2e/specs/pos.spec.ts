import { expect, test } from '@playwright/test';
import { api, stockedProduct, stockOf } from './helpers';

test('cashier flow: register the till, open a shift, scan, pay cash with change, receipt; stock and drawer follow', async ({ page }) => {
  const p = await stockedProduct(page, 'كريم تجربة الكاشير', 5, 250);
  await page.goto('/pos');
  // Register this browser as a till.
  await page.getByLabel('كود الجهاز (مثل C1)').fill('E1');
  await page.getByLabel('اسم الجهاز (مثل كاشير 1)').fill('كاشير المتصفح');
  await page.getByRole('button', { name: 'إضافة' }).click();
  // Open the shift.
  await page.getByLabel('النقدية المعدودة').fill('0');
  await page.getByRole('button', { name: 'فتح الوردية' }).click();
  // Scan twice (keyboard-wedge scanner = type + Enter).
  const scan = page.getByPlaceholder('الكود أو الباركود (F2)');
  for (let i = 0; i < 2; i++) {
    await scan.fill(String(p.code));
    await scan.press('Enter');
  }
  await expect(page.getByText('كريم تجربة الكاشير').first()).toBeVisible();
  // The coming invoice number is on screen while selling (read-only), and the sale gets exactly that number.
  const shown = page.getByTestId('pos-next-number');
  await expect(shown).toHaveAttribute('placeholder', /^1\d{3,}$/); // an admin's box is a search field showing the next number
  const expected = (await shown.getAttribute('placeholder'))!.trim();
  // Pay: F4, cash, 500 for a 500 bill → then 1000 for change.
  await page.keyboard.press('F4');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('الدفع');
  await dialog.getByRole('button', { name: 'نقدي' }).click();
  await dialog.locator('input[inputmode="decimal"]').first().fill('1000');
  await expect(dialog).toContainText('الباقي');
  await dialog.getByRole('button', { name: 'تأكيد البيع (Enter)' }).click();
  await expect(page.getByText(/تم البيع/).first()).toBeVisible();
  await expect(page.getByText(expected).first()).toBeVisible();
  await expect(page.getByRole('dialog')).toContainText(expected);

  expect(await stockOf(page, p.id)).toBe(3);
  // The cash went into the cashier's own box (made when they opened the shift), not a box of the device.
  const accounts = await api<{ name: string; type: string; balance: string }[]>(page, 'GET', '/treasury/accounts');
  const mine = accounts.filter((x) => x.type === 'CASH_BOX' && x.name.startsWith('خزنة ') && !x.name.includes('الرئيسية'));
  expect(mine.map((x) => Number(x.balance))).toEqual([500]);
});

test('the till refuses to sell more than is in stock', async ({ page }) => {
  const p = await stockedProduct(page, 'آخر قطعة', 1, 100);
  await page.goto('/pos');
  // A new browser: use the till registered in the previous test (its shift is still open).
  const value = await page.locator('select option', { hasText: 'E1' }).first().getAttribute('value');
  await page.locator('select').first().selectOption(value!);
  await page.getByRole('button', { name: 'استخدام هذا الجهاز' }).click();
  const scan = page.getByPlaceholder('الكود أو الباركود (F2)');
  await scan.fill(String(p.code));
  await scan.press('Enter');
  await scan.fill(String(p.code));
  await scan.press('Enter');
  // Wait for the second scan to land before paying.
  await expect(page.locator('table tbody tr input[inputmode="numeric"]')).toHaveValue('2');
  await page.keyboard.press('F4');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'نقدي' }).click();
  await dialog.getByRole('button', { name: 'تأكيد البيع (Enter)' }).click();
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: /الرصيد|المتاح|غير كاف/ }).first()).toBeVisible();
  expect(await stockOf(page, p.id)).toBe(1);
});

test('fast scanning: five scans in a row, no waiting between them, are five pieces (none lost or cut)', async ({ page }) => {
  const p = await stockedProduct(page, 'مسح سريع', 10, 50);
  await page.goto('/pos');
  const value = await page.locator('select option', { hasText: 'E1' }).first().getAttribute('value');
  if (value) {
    await page.locator('select').first().selectOption(value);
    await page.getByRole('button', { name: 'استخدام هذا الجهاز' }).click();
  }
  const scan = page.getByPlaceholder('الكود أو الباركود (F2)');
  await scan.click();
  // A keyboard-wedge scanner: the digits then Enter, as fast as the keyboard events go.
  for (let i = 0; i < 5; i++) await page.keyboard.type(`${p.code}\n`, { delay: 0 });
  await expect(page.getByText(/مسح سريع/).first()).toBeVisible();
  await expect(page.locator('table tbody tr')).toHaveCount(1);
  await expect(page.locator('table tbody tr input[inputmode="numeric"]')).toHaveValue('5', { timeout: 10_000 });
  await page.keyboard.press('Escape');
});

test('the name box finds an item by name; arrows and Enter add it', async ({ page }) => {
  const p = await stockedProduct(page, 'بلسم بحث بالاسم', 3, 80);
  await page.goto('/pos');
  const value = await page.locator('select option', { hasText: 'E1' }).first().getAttribute('value');
  if (value) {
    await page.locator('select').first().selectOption(value);
    await page.getByRole('button', { name: 'استخدام هذا الجهاز' }).click();
  }
  await expect(page.getByPlaceholder('الكود أو الباركود (F2)')).toBeFocused();
  await page.keyboard.press('F3');
  const byName = page.getByPlaceholder('اسم الصنف (F3)');
  await expect(byName).toBeFocused();
  // Like the old system's dropdown: the list is there before typing anything.
  await expect(page.getByRole('listbox').getByRole('option').first()).toBeVisible();
  await byName.pressSequentially('بلسم بحث');
  await expect(page.getByRole('option', { name: new RegExp(`${p.code}.*بلسم بحث بالاسم`) })).toBeVisible();
  await byName.press('Enter');
  await expect(page.locator('table tbody tr')).toHaveCount(1);
  await expect(page.locator('table tbody tr').first()).toContainText('بلسم بحث بالاسم');
  await page.keyboard.press('Escape');
});
