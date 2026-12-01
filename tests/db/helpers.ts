import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';

const envFile = resolve(__dirname, '../../.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

export const prisma = new PrismaClient({ datasourceUrl: process.env.TEST_DATABASE_URL });

let counter = 0;
const uniq = () => `${Date.now().toString(36)}${(counter++).toString(36)}`;

/** Minimal branch + sellable location + product with one default variant and a stock balance. */
export async function makeStock(onHand: number) {
  const u = uniq();
  const branch = await prisma.branch.create({ data: { code: `B${u}`.slice(0, 10), nameAr: 'فرع اختبار' } });
  const location = await prisma.storageLocation.create({
    data: { branchId: branch.id, code: `L${u}`.slice(0, 20), name: 'مخزن', isDefault: true },
  });
  const code = 1000 + Math.floor(Math.random() * 1_000_000_000);
  const product = await prisma.product.create({
    data: { code, nameAr: `صنف ${u}`, salePrice: new Prisma.Decimal('100.00') },
  });
  const variant = await prisma.productVariant.create({
    data: { productId: product.id, seq: 0, isDefault: true, avgCost: new Prisma.Decimal('60.0000') },
  });
  await prisma.inventoryBalance.create({ data: { variantId: variant.id, locationId: location.id, onHand } });
  return { branch, location, product, variant };
}

export async function makeLedgerAccounts() {
  const u = uniq();
  const cash = await prisma.ledgerAccount.create({
    data: { code: `C${u}`.slice(0, 20), nameAr: 'خزنة', nameEn: 'Cash', type: 'ASSET' },
  });
  const revenue = await prisma.ledgerAccount.create({
    data: { code: `R${u}`.slice(0, 20), nameAr: 'مبيعات', nameEn: 'Sales', type: 'REVENUE' },
  });
  return { cash, revenue };
}
