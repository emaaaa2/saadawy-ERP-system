import { Prisma } from '@prisma/client';

type Tx = Prisma.TransactionClient;

export interface SequenceOptions {
  prefix?: string;
  padding?: number;
  start?: number;
}

/**
 * Gapless counter (decision D07). The UPDATE row-locks the counter until the surrounding transaction
 * commits, so two cashiers can never receive the same number and a rolled-back transaction leaves no gap.
 * Must always be called inside the business transaction that uses the number.
 */
export async function nextSequence(tx: Tx, key: string, opts: SequenceOptions = {}): Promise<{ value: bigint; formatted: string }> {
  const prefix = opts.prefix ?? '';
  const padding = opts.padding ?? 6;
  const start = BigInt(opts.start ?? 1);
  await tx.$executeRaw`
    INSERT INTO document_sequences ("key", "prefix", "nextValue", "padding")
    VALUES (${key}, ${prefix}, ${start}, ${padding})
    ON CONFLICT ("key") DO NOTHING`;
  const rows = await tx.$queryRaw<{ value: bigint; prefix: string; padding: number }[]>`
    UPDATE document_sequences SET "nextValue" = "nextValue" + 1
    WHERE "key" = ${key}
    RETURNING "nextValue" - 1 AS value, "prefix", "padding"`;
  const row = rows[0]!;
  const digits = row.value.toString();
  const formatted = `${row.prefix}${row.padding > 0 ? digits.padStart(row.padding, '0') : digits}`;
  return { value: row.value, formatted };
}

/** Formatted document number for a branch, e.g. ADJ-01-000042. */
export function branchDocument(tx: Tx, type: string, branchCode: string) {
  return nextSequence(tx, `${type}:${branchCode}`, { prefix: `${type}-${branchCode}-`, padding: 6 });
}
