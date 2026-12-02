import { defineConfig } from 'vitest/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export default defineConfig({
  esbuild: {
    jsx: 'automatic',
  },
  test: {
    environment: 'node',
    testTimeout: 15000,
    minWorkers: 1,
    maxWorkers: 6,
    exclude: ['**/*.spec.ts', '**/node_modules/**', '**/.next/**'],
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@delmaredigital/payload-puck/client': path.resolve(
        __dirname,
        './tests/setup/payloadPuckClientShim.ts',
      ),
    },
  },
});
