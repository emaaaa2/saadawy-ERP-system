import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { defineConfig } from '@playwright/test';

// Browser end-to-end tests (phase 18). Run with `npm run test:e2e`: tests/e2e/run.mjs starts an isolated API + web
// on their own ports and a throwaway database, then runs this config.
const cached = resolve(homedir(), 'AppData/Local/ms-playwright/chromium-1217/chrome-win64/chrome.exe');
const executablePath = process.env.PW_CHROMIUM ?? (existsSync(cached) ? cached : undefined);

export const OWNER_STATE = resolve(__dirname, '../../.local/suite-logs/e2e-owner.json');

export default defineConfig({
  testDir: './specs',
  outputDir: '../../.local/suite-logs/e2e-results',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['json', { outputFile: '../../.local/suite-logs/e2e-results.json' }], ['html', { outputFolder: '../../.local/suite-logs/e2e-report', open: 'never' }]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:5300',
    locale: 'ar-EG',
    timezoneId: 'Africa/Cairo',
    viewport: { width: 1366, height: 800 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    launchOptions: executablePath ? { executablePath } : {},
  },
  projects: [
    { name: 'setup', testMatch: /setup\.ts$/ },
    { name: 'app', testMatch: /\.spec\.ts$/, dependencies: ['setup'], use: { storageState: OWNER_STATE } },
  ],
});
