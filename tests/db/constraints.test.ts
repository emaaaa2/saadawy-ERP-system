import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import { makeLedgerAccounts, makeStock, prisma } from './helpers';

afterAll(() => prisma.$disconnect());

describe('inventory guarantees', () => {
  it('rejects a negative on-hand balance at the database level', async () => {
    const { variant, location } = await makeStock(2);
    await expect(
      prisma.inventoryBalance.update({
        where: { variantId_locationId: { variantId: variant.id, locationId: location.id } },
        data: { onHand: { decrement: 3 } },
      }),
    ).rejects.toThrow(/inventory_balances_on_hand_nonneg/);
  });

  it('rejects reserving more than on-hand', async () => {
    const { variant, location } = await makeStock(2);
    await expect(
      prisma.inventoryBalance.update({
        where: { variantId_locationId: { variantId: variant.id, locationId: location.id } },
        data: { reserved: 3 },
      }),
    ).rejects.toThrow(/inventory_balances_reserved_valid/);
  });

  it('inventory movements are append-only', async () => {
    const { variant, location } = await makeStock(5);
    const mv = await prisma.inventoryMovement.create({
      data: {
        variantId: variant.id,
        locationId: location.id,
        type: 'OPENING',
        quantity: 5,
        unitCost: new Prisma.Decimal('60'),
        balanceAfter: 5,
        refType: 'TEST',
        refId: randomUUID(),
      },
    });
    await expect(prisma.inventoryMovement.update({ where: { id: mv.id }, data: { reason: 'x' } })).rejects.toThrow(
      /append-only/,
    );
    await expect(prisma.inventoryMovement.delete({ where: { id: mv.id } })).rejects.toThrow(/append-only/);
  });

  it('6 concurrent cashiers cannot oversell 5 units (conditional atomic decrement)', async () => {
    const { variant, location } = await makeStock(5);
    const sellOne = () =>
      prisma.$transaction(async (tx) => {
        const n = await tx.$executeRaw`
          UPDATE inventory_balances SET "onHand" = "onHand" - 1, "updatedAt" = now()
          WHERE "variantId" = ${variant.id}::uuid AND "locationId" = ${location.id}::uuid
            AND "onHand" - "reserved" >= 1`;
        if (n !== 1) throw new Error('INSUFFICIENT_STOCK');
        return true;
      });
    const results = await Promise.allSettled(Array.from({ length: 6 }, sellOne));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const bal = await prisma.inventoryBalance.findUniqueOrThrow({
      where: { variantId_locationId: { variantId: variant.id, locationId: location.id } },
    });
    expect(bal.onHand).toBe(0);
  });
});

describe('catalog guarantees', () => {
  it('a barcode can belong to only one variant across all products', async () => {
    const a = await makeStock(0);
    const b = await makeStock(0);
    const value = `BC-${randomUUID()}`;
    await prisma.productBarcode.create({ data: { variantId: a.variant.id, value, kind: 'ORIGINAL' } });
    await expect(
      prisma.productBarcode.create({ data: { variantId: b.variant.id, value, kind: 'INTERNAL' } }),
    ).rejects.toThrow(/Unique constraint/);
  });

  it('a product has at most one default variant', async () => {
    const { product } = await makeStock(0);
    await expect(
      prisma.productVariant.create({ data: { productId: product.id, seq: 1, isDefault: true } }),
    ).rejects.toThrow();
  });

  it('product codes start at 1000', async () => {
    await expect(
      prisma.product.create({ data: { code: 999, nameAr: 'x', salePrice: new Prisma.Decimal(1) } }),
    ).rejects.toThrow(/products_code_min/);
  });
});

describe('double-entry guarantees', () => {
  const entry = () => ({
    number: `JE-${randomUUID()}`,
    entryDate: new Date(),
    refType: 'TEST',
    refId: randomUUID(),
    createdById: randomUUID(),
  });

  it('accepts a balanced entry', async () => {
    const { cash, revenue } = await makeLedgerAccounts();
    const je = await prisma.journalEntry.create({
      data: {
        ...entry(),
        lines: {
          create: [
            { ledgerAccountId: cash.id, debit: new Prisma.Decimal('250.00') },
            { ledgerAccountId: revenue.id, credit: new Prisma.Decimal('250.00') },
          ],
        },
      },
    });
    expect(je.id).toBeTruthy();
  });

  it('rejects an unbalanced entry at commit', async () => {
    const { cash, revenue } = await makeLedgerAccounts();
    await expect(
      prisma.journalEntry.create({
        data: {
          ...entry(),
          lines: {
            create: [
              { ledgerAccountId: cash.id, debit: new Prisma.Decimal('250.00') },
              { ledgerAccountId: revenue.id, credit: new Prisma.Decimal('249.99') },
            ],
          },
        },
      }),
    ).rejects.toThrow(/not balanced/);
  });

  it('rejects a line that is both debit and credit', async () => {
    const { cash } = await makeLedgerAccounts();
    await expect(
      prisma.journalEntry.create({
        data: {
          ...entry(),
          lines: {
            create: [{ ledgerAccountId: cash.id, debit: new Prisma.Decimal(1), credit: new Prisma.Decimal(1) }],
          },
        },
      }),
    ).rejects.toThrow(/journal_lines_one_side/);
  });
});

describe('sales document guarantees', () => {
  const invoice = (branchId: string) => ({
    idempotencyKey: randomUUID(),
    branchId,
    createdById: randomUUID(),
    subtotal: new Prisma.Decimal(0),
    grandTotal: new Prisma.Decimal(0),
  });

  it('a posted invoice must carry a number, a draft must not', async () => {
    const { branch } = await makeStock(0);
    await expect(prisma.salesInvoice.create({ data: { ...invoice(branch.id), status: 'POSTED' } })).rejects.toThrow(
      /sales_invoices_number_when_posted/,
    );
    await expect(
      prisma.salesInvoice.create({ data: { ...invoice(branch.id), number: `INV-${randomUUID()}` } }),
    ).rejects.toThrow(/sales_invoices_number_when_posted/);
  });

  it('the same idempotency key cannot create two invoices', async () => {
    const { branch } = await makeStock(0);
    const data = invoice(branch.id);
    await prisma.salesInvoice.create({ data });
    await expect(prisma.salesInvoice.create({ data })).rejects.toThrow(/Unique constraint/);
  });
});
