import { expect, test } from '@playwright/test';
import { stockOf } from './helpers';

test('create a product with opening stock from the form, then find it by name and by barcode', async ({ page }) => {
  const name = `سيروم تجربة المتصفح ${Date.now() % 100000}`;
  await page.goto('/products/new');
  await page.getByLabel('اسم الصنف (عربي)').fill(name);
  await page.getByLabel('سعر الشراء').fill('100');
  await page.getByLabel('سعر البيع القطاعي').fill('250');
  await page.getByRole('button', { name: 'رصيد البداية' }).first().click();
  await page.getByPlaceholder('الكمية').first().fill('7');
  await page.getByRole('button', { name: 'حفظ' }).click();
  await expect(page).toHaveURL(/\/products\/[0-9a-f-]{36}$/);
  const id = page.url().split('/').pop()!;
  expect(await stockOf(page, id)).toBe(7);

  const code = await page.evaluate(async (pid) => (await (await fetch(`/api/v1/products/${pid}`)).json()).code, id);
  for (const q of [name.split(' ').slice(0, 3).join(' '), String(code)]) {
    await page.goto(`/products`);
    const search = page.getByRole('searchbox').or(page.getByPlaceholder(/ابحث|امسح/)).first();
    await search.fill(q);
    await expect(page.getByText(name).first()).toBeVisible();
  }
});
