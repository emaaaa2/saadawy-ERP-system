import { Controller, Get, Module } from '@nestjs/common';
import { APP_DEFAULTS } from '@saadawy/shared';
import { PrismaService } from '../prisma/prisma.service';

const startedAt = new Date();

@Controller('system')
export class SystemController {
  constructor(private readonly prisma: PrismaService) {}

  /** Liveness + database check, used by the status bar and the Windows service watchdog. */
  @Get('health')
  async health() {
    let database: 'up' | 'down' = 'up';
    let migrations: number | null = null;
    try {
      const rows = await this.prisma.$queryRaw<{ n: bigint }[]>`
        SELECT count(*)::bigint AS n FROM _prisma_migrations WHERE finished_at IS NOT NULL`;
      migrations = Number(rows[0]?.n ?? 0);
    } catch {
      database = 'down';
    }
    return {
      status: database === 'up' ? 'ok' : 'degraded',
      database,
      migrations,
      version: process.env.npm_package_version ?? '0.1.0',
      timeZone: APP_DEFAULTS.timeZone,
      serverTime: new Date().toISOString(),
      uptimeSeconds: Math.round((Date.now() - startedAt.getTime()) / 1000),
    };
  }
}

@Module({ controllers: [SystemController] })
export class SystemModule {}
