import { expect, test } from '@playwright/test';
import { api, openTill, stockedProduct, stockOf } from './helpers';

test('an admin opens an issued invoice from the number box, changes it, and only the difference moves', async ({ page }) => {
  const one = await stockedProduct(page, 'صنف التعديل', 5, 300);
  const two = await stockedProduct(page, 'صنف مضاف', 5, 100);
  await openTill(page);
  const scan = page.getByPlaceholder('الكود أو الباركود (F2)');
  const box = page.getByTestId('pos-next-number');
  for (let i = 0; i < 2; i++) {
    await scan.fill(String(one.code));
    await scan.press('Enter');
  }
  await expect(page.getByText('صنف التعديل').first()).toBeVisible();
  await expect(box).toHaveAttribute('placeholder', /^\d{4,}$/);
  const number = (await box.getAttribute('placeholder'))!;

  // A sale on the screen is never dropped by a search.
  await box.fill('1');
  await box.press('Enter');
  await expect(page.getByText('خلّص الفاتورة اللي قدامك أو علّقها الأول')).toBeVisible();
  await expect(page.getByText('صنف التعديل').first()).toBeVisible();

  await page.keyboard.press('F4');
  await page.getByRole('dialog').getByRole('button', { name: 'تأكيد البيع (Enter)' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'بيع جديد' }).click();
  expect(await stockOf(page, one.id)).toBe(3);

  await box.fill('999999');
  await box.press('Enter');
  await expect(page.getByText(/الفاتورة غير موجود/).first()).toBeVisible();

  await box.fill(number);
  await box.press('Enter');
  await expect(page.getByText(`بتعدّل فاتورة رقم ${number}`)).toBeVisible();
  // 2 × 300 → 1 × 250 less 10%, plus another product at 100 with 5 pounds off → 225 + 95 = 320.
  const row = page.getByRole('row').filter({ hasText: 'صنف التعديل' });
  await row.getByRole('button').first().click();
  await row.getByLabel('السعر').fill('250');
  await row.locator('input').nth(2).fill('10');
  await scan.fill(String(two.code));
  await scan.press('Enter');
  const added = page.getByRole('row').filter({ hasText: 'صنف مضاف' });
  await added.locator('input').nth(2).fill('5');
  await added.getByLabel('نوع الخصم').selectOption('AMOUNT');
  await expect(page.locator('aside').last()).toContainText('٣٢٠');

  await page.getByRole('button', { name: 'حفظ التعديل (F4)' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText(/ادفع للعميل .*٢٨٠/);
  await expect(dialog.getByLabel('خزنة النقدي')).toBeVisible();
  await dialog.getByLabel('سبب التعديل (اختياري)').fill('كتبت الصنف غلط');
  await dialog.getByRole('button', { name: 'حفظ التعديل (Enter)' }).click();
  await expect(page.getByRole('dialog')).toContainText(`تم تعديل الفاتورة ${number}`);
  await page.getByRole('dialog').getByRole('button', { name: 'بيع جديد' }).click();
  await expect(box).toHaveAttribute('placeholder', String(Number(number) + 1)); // back to a new sale, no number used up
  expect(await stockOf(page, one.id)).toBe(4);
  expect(await stockOf(page, two.id)).toBe(4);

  // The invoice page shows the history, and its Edit button opens the till on the same invoice.
  const { items } = await api<{ items: { id: string; number: string; grandTotal: string }[] }>(page, 'GET', `/invoices?q=${number}`);
  expect(items[0]).toMatchObject({ number, grandTotal: '320' });
  await page.goto(`/invoices/${items[0]!.id}`);
  await expect(page.getByText('سجل التعديلات')).toBeVisible();
  await page.getByText('كتبت الصنف غلط').click();
  await expect(page.locator('details')).toContainText('قبل');
  await page.getByRole('link', { name: 'تعديل', exact: true }).click();
  await expect(page.getByText(`بتعدّل فاتورة رقم ${number}`)).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'صنف مضاف' }).getByLabel('نوع الخصم')).toHaveValue('PERCENT'); // 5 of 100 is exactly 5%
  await page.getByRole('button', { name: 'إلغاء التعديل' }).click();
  await expect(page.getByText(`بتعدّل فاتورة رقم ${number}`)).toBeHidden();
});
