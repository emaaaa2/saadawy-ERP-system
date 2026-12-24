import { expect, test } from '@playwright/test';
import { api, openTill, stockedProduct } from './helpers';

test('purchase voucher: shown for the customer at the till, applied only on "activate", used once; a return of it gives a voucher back', async ({ page }) => {
  const p = await stockedProduct(page, 'عطر القسيمة', 5, 300);
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
  const issued = await api<{ code: string }>(page, 'POST', '/vouchers', { customer: { name: 'عميلة القسيمة', phone: '01055566677' }, amount: '500', expiresAt: today });

  await openTill(page);
  const scan = page.getByPlaceholder('الكود أو الباركود (F2)');
  await scan.fill(String(p.code));
  await scan.press('Enter');
  await expect(page.getByText('عطر القسيمة').first()).toBeVisible();

  // Choosing the customer shows her voucher, but the net stays the full price until the cashier activates it.
  await page.getByRole('button', { name: /عميل نقدي/ }).click();
  await page.getByLabel('هاتف العميل').fill('01055566677');
  await page.getByRole('dialog').getByRole('button', { name: 'حفظ' }).click();
  const offer = page.getByText(issued.code);
  await expect(offer).toBeVisible();
  await expect(page.getByText('الصافي')).toBeVisible();
  await page.getByRole('button', { name: 'تفعيل' }).click();
  await expect(page.getByText('قسيمة مفعّلة')).toBeVisible();
  await expect(page.getByText('المطلوب دفعه')).toBeVisible();
  // The voucher (500) is bigger than the bill (300): the cashier is warned the rest is lost.
  await expect(page.getByText(/الباقي .*هيسقط/).first()).toBeVisible();

  await page.keyboard.press('F4');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText(issued.code);
  await dialog.getByRole('button', { name: 'تأكيد البيع (Enter)' }).click();
  await expect(page.getByText(/تم البيع/).first()).toBeVisible();

  const used = await api<{ status: string; usedAmount: string; forfeitedAmount: string; usedOn: { id: string } }>(page, 'GET', `/vouchers/code/${issued.code}`);
  expect(used).toMatchObject({ status: 'USED', usedAmount: '300.00', forfeitedAmount: '200.00' });

  // Returning what the voucher paid for: the refund is a new voucher, never money.
  await page.goto(`/invoices/${used.usedOn.id}?return=1`);
  const ret = page.getByRole('dialog');
  await expect(ret).toContainText('اتدفع بقسيمة شراء');
  await ret.locator('input[type="number"]').first().fill('1');
  await ret.getByLabel('السبب').fill('مش مناسب');
  await expect(ret.getByLabel('رد المبلغ بـ')).toHaveValue('__voucher__');
  await ret.getByRole('button', { name: 'تسجيل المرتجع' }).click();
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: /قسيمة شراء SV-/ }).first()).toBeVisible();

  // Both vouchers are on the vouchers page: the used one and the one the return gave back.
  await page.goto('/vouchers?q=01055566677');
  await expect(page.getByRole('row').filter({ hasText: issued.code })).toContainText('مستخدمة');
  await expect(page.getByRole('row').filter({ hasText: 'فعالة' })).toHaveCount(1);
});
