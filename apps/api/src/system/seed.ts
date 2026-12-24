import { Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { ALL_PERMISSIONS, APP_DEFAULTS, DEFAULT_ROLES, PERMISSIONS } from '@saadawy/shared';
import { ensureDefaultCashBoxes, ensurePaymentMethods } from '../finance/cash';
import { ensureExpenseCategories } from '../finance/expenses.service';
import { seedChartOfAccounts } from '../finance/ledger';

/**
 * Idempotent system data, run on every API start (no demo data — R35):
 * - permission catalog always mirrors the code;
 * - system roles are created once (owners may edit them later), SUPER_ADMIN always keeps every permission;
 * - document sequences exist with their starting numbers.
 */
export async function seedSystemData(prisma: PrismaClient | Prisma.TransactionClient) {
  // A permission added in a later version reaches the existing system roles that list it by default (e.g. the owner
  // gets "issue purchase vouchers"); roles an owner edited keep everything else as they set it.
  const known = new Set((await prisma.permission.findMany({ select: { key: true } })).map((p) => p.key));
  const added = known.size ? ALL_PERMISSIONS.filter((k) => !known.has(k)) : [];
  for (const key of ALL_PERMISSIONS) {
    const p = PERMISSIONS[key];
    await prisma.permission.upsert({
      where: { key },
      create: { key, module: p.module, nameAr: p.ar, nameEn: p.en },
      update: { module: p.module, nameAr: p.ar, nameEn: p.en },
    });
  }

  for (const [roleKey, def] of Object.entries(DEFAULT_ROLES)) {
    const existing = await prisma.role.findUnique({ where: { key: roleKey } });
    if (!existing) {
      await prisma.role.create({
        data: {
          key: roleKey,
          nameAr: def.ar,
          nameEn: def.en,
          isSystem: true,
          maxDiscountPercent: def.maxDiscountPercent ? new Prisma.Decimal(def.maxDiscountPercent) : null,
          permissions: { create: def.permissions.map((permissionKey) => ({ permissionKey })) },
        },
      });
    } else if (added.length && roleKey !== 'SUPER_ADMIN') {
      const grant = added.filter((k) => def.permissions.includes(k));
      if (grant.length) await prisma.rolePermission.createMany({ data: grant.map((permissionKey) => ({ roleId: existing.id, permissionKey })), skipDuplicates: true });
    }
    if (existing && roleKey === 'SUPER_ADMIN') {
      await prisma.rolePermission.createMany({
        data: ALL_PERMISSIONS.map((permissionKey) => ({ roleId: existing.id, permissionKey })),
        skipDuplicates: true,
      });
    }
  }

  const sequences: { key: string; prefix: string; nextValue: number; padding: number }[] = [
    { key: 'PRODUCT', prefix: '', nextValue: APP_DEFAULTS.productCodeStart, padding: 0 },
    { key: 'CUSTOMER', prefix: '', nextValue: 1, padding: 0 },
    { key: 'SUPPLIER', prefix: '', nextValue: 1, padding: 0 },
    { key: 'EMPLOYEE', prefix: '', nextValue: 1, padding: 0 },
  ];
  for (const s of sequences) {
    await prisma.documentSequence.upsert({
      where: { key: s.key },
      create: { ...s, nextValue: BigInt(s.nextValue) },
      update: {},
    });
  }
  await seedChartOfAccounts(prisma);
  await ensureDefaultCashBoxes(prisma);
  await ensurePaymentMethods(prisma);
  await ensureExpenseCategories(prisma);
  new Logger('Seed').log(`System data ready (${ALL_PERMISSIONS.length} permissions, ${Object.keys(DEFAULT_ROLES).length} system roles)`);
}
