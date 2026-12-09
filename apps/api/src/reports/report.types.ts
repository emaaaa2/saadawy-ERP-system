import type { PermissionKey } from '@saadawy/shared';
import type { Prisma } from '@prisma/client';
import type { AuthUser } from '../auth/auth.types';

export type ColumnType = 'text' | 'money' | 'int' | 'percent' | 'date' | 'datetime';

export interface Column {
  key: string;
  ar: string;
  en: string;
  type: ColumnType;
  /** Cost / profit columns: dropped unless the user holds reports.view_profit. */
  profit?: boolean;
  /** Summed in the totals row. */
  total?: boolean;
}

export type Row = Record<string, string | number | null> & { _link?: string | null };

export interface ReportFilters {
  from: string; // YYYY-MM-DD (Cairo)
  to: string;
  branchId?: string;
  days?: number;
  limit: number;
}

export interface ReportContext {
  tx: Prisma.TransactionClient;
  user: AuthUser;
  f: ReportFilters;
  /** Instants bounding the Cairo calendar days [from, to]. */
  start: Date;
  end: Date;
  /** SQL condition limiting `alias."branchId"` to the chosen branch / the user's branches. */
  branch: (column: Prisma.Sql) => Prisma.Sql;
  canProfit: boolean;
}

export interface ReportDef {
  key: string;
  group: 'sales' | 'inventory' | 'finance' | 'customers' | 'purchasing' | 'shipping' | 'hr';
  ar: string;
  en: string;
  /** Required on top of reports.view. */
  permissions?: PermissionKey[];
  /** Filters the screen shows. */
  filters: ('range' | 'branch' | 'days' | 'limit')[];
  columns: Column[];
  /** Optional chart: x column and y column keys. */
  chart?: { type: 'bar' | 'line'; x: string; y: string };
  run: (ctx: ReportContext) => Promise<Row[]>;
}
