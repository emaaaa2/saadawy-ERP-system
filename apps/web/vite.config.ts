/// <reference types="vitest/config" />
import { fileURLToPath, URL } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      // Use the shared package from source so the browser gets ESM.
      '@saadawy/shared': fileURLToPath(new URL('../../packages/shared/src/index.ts', import.meta.url)),
    },
  },
  build: {
    rollupOptions: {
      output: {
        // Libraries change far less often than the app: a separate file stays cached across releases.
        manualChunks(id) {
          // Only libraries every page needs; the rest (e.g. barcodes) stay with the pages that use them.
          if (/node_modules[\\/](react|react-dom|scheduler|react-router)[\\/]/.test(id)) return 'react';
          if (/node_modules[\\/](@tanstack|i18next|react-i18next|decimal\.js|sonner|@radix-ui|@floating-ui|tailwind-merge|clsx|lucide-react)[\\/]/.test(id)) return 'vendor';
          return undefined;
        },
      },
    },
  },
  server: {
    host: true,
    port: 5173,
    // API_PROXY_TARGET lets a second, isolated instance run side by side (e.g. against the test database).
    proxy: { '/api': process.env.API_PROXY_TARGET ?? 'http://127.0.0.1:3000' },
  },
  test: {
    include: ['src/**/*.test.ts'],
  },
});
