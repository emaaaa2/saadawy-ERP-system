/**
 * Server-side command line (run on the master host by the update and status scripts):
 *
 *   node app/api/dist/system/cli.js health          → JSON health (database, migrations, Arabic search index)
 *   node app/api/dist/system/cli.js backup          → takes a backup now (before an update); exit code 1 if it failed
 *   node app/api/dist/system/cli.js restore-file <archive.sdbk> --yes
 *                                                   → disaster recovery on a new master host: replaces ALL data with
 *                                                     the archive (stop the SaadawyERP-API service first)
 *   node app/api/dist/system/cli.js reset-password <username>
 *                                                   → for a forgotten password: asks for a new one (typed hidden,
 *                                                     twice), unlocks the account, signs it out everywhere, and asks
 *                                                     for a fresh password at the next sign-in. Audited.
 *   node app/api/dist/system/cli.js remove-password <username>
 *                                                   → the owner's choice: this account then signs in with its username
 *                                                     only (any or no password). reset-password gives it one again. Audited.
 *
 * Starts the application without its background jobs and without an HTTP port.
 */
import 'reflect-metadata';
process.env.DISABLE_JOBS = 'true';
import { NestFactory } from '@nestjs/core';
import { createInterface } from 'node:readline';
import { AppModule } from '../app';
import { AuditService } from '../audit/audit.service';
import { NO_PASSWORD, hashPassword, passwordProblems, passwordSchema } from '../auth/password';
import { BackupService } from '../backup/backup.service';
import { PrismaService } from '../prisma/prisma.service';
import { SystemController } from './system.controller';

/**
 * Reads a password from the keyboard, showing * for each character (so it is clear that typing works) but never the
 * characters themselves. Backspace deletes, Enter finishes, Ctrl+C cancels. Without a keyboard (piped input) it reads a line.
 */
function askHidden(question: string): Promise<string> {
  process.stdout.write(question);
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    return new Promise((resolve) => {
      const rl = createInterface({ input: stdin });
      rl.once('line', (line) => {
        rl.close();
        process.stdout.write('\n');
        resolve(line);
      });
    });
  }
  return new Promise((resolve) => {
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.off('data', onData);
          stdin.setRawMode(false);
          stdin.pause();
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          process.stdout.write('\nاتلغى\n');
          process.exit(130);
        }
        if (ch === '\u0008' || ch === '\u007f') {
          if (value.length) {
            value = value.slice(0, -1);
            process.stdout.write('\b \b');
          }
          continue;
        }
        if (ch < ' ') continue;
        value += ch;
        process.stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}

async function resetPassword(app: Awaited<ReturnType<typeof NestFactory.createApplicationContext>>, username: string) {
  const prisma = app.get(PrismaService);
  const user = await prisma.user.findUnique({ where: { username: username.trim().toLowerCase() } });
  if (!user) throw new Error(`مفيش مستخدم باسم "${username}"`);
  for (;;) {
    const first = await askHidden(`كلمة المرور الجديدة لـ ${user.username}: `);
    const problem = passwordSchema.safeParse(first).error?.issues[0]?.message ?? passwordProblems(first, user.username);
    if (problem) {
      console.log(`  ${problem} — جربي تاني`);
      continue;
    }
    if ((await askHidden('اكتبيها تاني للتأكيد: ')) !== first) {
      console.log('  الكلمتين مش زي بعض — جربي تاني');
      continue;
    }
    const passwordHash = await hashPassword(first);
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: user.id }, data: { passwordHash, mustChangePassword: false, failedLoginCount: 0, lockedUntil: null } });
      await tx.userSession.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
      await app.get(AuditService).record(tx, { userId: null }, { action: 'user.reset_password', entityType: 'User', entityId: user.id, after: { via: 'server command line' } });
    });
    console.log(`تم: كلمة مرور ${user.username} اتغيرت والحساب اتفتح. ادخلي بيها على طول.`);
    return;
  }
}

async function removePassword(app: Awaited<ReturnType<typeof NestFactory.createApplicationContext>>, username: string) {
  const prisma = app.get(PrismaService);
  const user = await prisma.user.findUnique({ where: { username: username.trim().toLowerCase() } });
  if (!user) throw new Error(`مفيش مستخدم باسم "${username}"`);
  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: user.id }, data: { passwordHash: NO_PASSWORD, mustChangePassword: false, failedLoginCount: 0, lockedUntil: null } });
    await app.get(AuditService).record(tx, { userId: null }, { action: 'user.password_removed', entityType: 'User', entityId: user.id, after: { via: 'server command line' } });
  });
  console.log(`تم: ${user.username} بقى يدخل باسم المستخدم بس، من غير كلمة مرور. لو عايزة ترجعي كلمة مرور: npm run reset-password -- ${user.username}`);
}

async function main() {
  const cmd = process.argv[2];
  if (!['health', 'backup', 'restore-file', 'reset-password', 'remove-password'].includes(cmd ?? '')) {
    console.error('usage: cli.js health | backup | restore-file <archive.sdbk> --yes | reset-password <username> | remove-password <username>');
    process.exit(2);
  }
  if (cmd === 'restore-file' && (!process.argv[3] || !process.argv.includes('--yes'))) {
    console.error('restore-file replaces ALL data with the archive. Usage: cli.js restore-file <archive.sdbk> --yes');
    process.exit(2);
  }
  if ((cmd === 'reset-password' || cmd === 'remove-password') && !process.argv[3]) {
    console.error(`Usage: cli.js ${cmd} <username>   (example: ${cmd} admin)`);
    process.exit(2);
  }
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  let code = 0;
  try {
    if (cmd === 'reset-password') {
      await resetPassword(app, process.argv[3]!);
    } else if (cmd === 'remove-password') {
      await removePassword(app, process.argv[3]!);
    } else if (cmd === 'health') {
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
