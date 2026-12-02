import { resolve } from 'node:path';
import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// SWC keeps decorator metadata, which NestJS dependency injection needs.
// API tests run against the isolated TEST database, rebuilt from the migrations before each run.
export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    globalSetup: ['../../tests/db/global-setup.ts'],
    env: { NODE_ENV: 'test', STORAGE_DIR: resolve(__dirname, '../../.local/test-storage') },
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 120000,
  },
});
