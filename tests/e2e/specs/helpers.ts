import { expect, type Page } from '@playwright/test';

export const OWNER = { username: 'owner', password: 'Saadawy2026!' };

/** Calls the API with the page's own session (cookie + CSRF header), for test setup and checks. */
export async function api<T = any>(page: Page, method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const cookies = await page.context().cookies();
  const csrf = decodeURIComponent(cookies.find((c) => c.name === 'csrf')?.value ?? '');
  const res = await page.request.fetch(`/api/v1${path}`, { method, data: body, headers: { 'X-CSRF-Token': csrf, ...headers } });
  expect(res.ok(), `${method} ${path} → ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}

let n = 0;
/** A product with stock, created through the API (its UI has its own test). */
export async function stockedProduct(page: Page, nameAr: string, quantity = 5, price = 250) {
  n++;
  return api<{ id: string; code: number; variants: { id: string }[] }>(page, 'POST', '/products', {
    nameAr: `${nameAr} ${Date.now() % 100000}-${n}`,
    purchaseCost: String(price / 2),
    salePrice: String(price),
    variants: [{ openingStock: [{ quantity }] }],
  });
}

export async function stockOf(page: Page, productId: string) {
  const p = await api<{ variants: { onHand: number; available: number }[] }>(page, 'GET', `/products/${productId}`);
  return p.variants[0].onHand;
}

/** Uses the till registered by the POS tests (E1), or registers one and opens its shift. */
export async function openTill(page: Page) {
  await page.goto('/pos');
  // Wait until the till page has decided what to show: the device form, the device list, or the open till.
  await expect(page.getByLabel('كود الجهاز (مثل C1)').or(page.getByRole('button', { name: 'استخدام هذا الجهاز' })).or(page.getByPlaceholder('الكود أو الباركود (F2)')).first()).toBeVisible();
  const existing = await page.locator('select option', { hasText: 'E1' }).first().getAttribute('value', { timeout: 3_000 }).catch(() => null);
  if (existing) {
    await page.locator('select').first().selectOption(existing);
    await page.getByRole('button', { name: 'استخدام هذا الجهاز' }).click();
  } else if (await page.getByLabel('كود الجهاز (مثل C1)').isVisible().catch(() => false)) {
    await page.getByLabel('كود الجهاز (مثل C1)').fill('E1');
    await page.getByLabel('اسم الجهاز (مثل كاشير 1)').fill('كاشير المتصفح');
    await page.getByRole('button', { name: 'إضافة' }).click();
  }
  await expect(page.getByLabel('النقدية المعدودة').or(page.getByPlaceholder('الكود أو الباركود (F2)')).first()).toBeVisible();
  if (await page.getByLabel('النقدية المعدودة').isVisible()) {
    await page.getByLabel('النقدية المعدودة').fill('0');
    await page.getByRole('button', { name: 'فتح الوردية' }).click();
  }
  await expect(page.getByPlaceholder('الكود أو الباركود (F2)')).toBeVisible();
}
