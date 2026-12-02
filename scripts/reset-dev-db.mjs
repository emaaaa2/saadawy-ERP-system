// Development only: wipes the local dev database (DATABASE_URL) and re-applies all migrations.
// Refuses to run unless the URL points at localhost, so it can never touch a production server.
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';

if (existsSync('.env')) process.loadEnvFile('.env');
const url = process.env.DATABASE_URL ?? '';
if (!/@(localhost|127\.0\.0\.1):/.test(url) || process.env.NODE_ENV === 'production') {
  console.error('Refusing to reset: DATABASE_URL is not a local development database.');
  process.exit(1);
}
const prisma = new PrismaClient({ datasourceUrl: url });
await prisma.$executeRawUnsafe('DROP SCHEMA IF EXISTS public CASCADE');
await prisma.$executeRawUnsafe('CREATE SCHEMA public');
await prisma.$disconnect();
execSync('npx prisma migrate deploy', { stdio: 'inherit' });
console.log('Dev database reset. Start the API and open the app to run first-time setup.');
