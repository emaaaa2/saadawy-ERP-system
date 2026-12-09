/**
 * Server-side command line (run on the master host by the update and status scripts):
 *
 *   node app/api/dist/system/cli.js health          → JSON health (database, migrations, Arabic search index)
 *   node app/api/dist/system/cli.js backup          → takes a backup now (before an update); exit code 1 if it failed
 *   node app/api/dist/system/cli.js restore-file <archive.sdbk> --yes
 *                                                   → disaster recovery on a new master host: replaces ALL data with
 *                                                     the archive (stop the SaadawyERP-API service first)
 *
 * Starts the application without its background jobs and without an HTTP port.
 */
import 'reflect-metadata';
process.env.DISABLE_JOBS = 'true';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app';
import { BackupService } from '../backup/backup.service';
import { PrismaService } from '../prisma/prisma.service';
import { SystemController } from './system.controller';

async function main() {
  const cmd = process.argv[2];
  if (!['health', 'backup', 'restore-file'].includes(cmd ?? '')) {
    console.error('usage: cli.js health | backup | restore-file <archive.sdbk> --yes');
    process.exit(2);
  }
  if (cmd === 'restore-file' && (!process.argv[3] || !process.argv.includes('--yes'))) {
    console.error('restore-file replaces ALL data with the archive. Usage: cli.js restore-file <archive.sdbk> --yes');
    process.exit(2);
  }
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  let code = 0;
  try {
    if (cmd === 'health') {
      console.log(JSON.stringify(await new SystemController(app.get(PrismaService)).health()));
    } else if (cmd === 'restore-file') {
      console.log(JSON.stringify(await app.get(BackupService).restoreFile(process.argv[3]!)));
    } else {
      const b = await app.get(BackupService).run('MANUAL');
      console.log(JSON.stringify({ name: b.name, status: b.status, sizeBytes: b.sizeBytes, copies: b.copies, error: b.error }));
      if (b.status !== 'SUCCESS') code = 1;
    }
  } catch (e) {
    console.error((e as Error).message);
    code = 1;
  } finally {
    await app.close();
  }
  process.exit(code);
}

void main();
