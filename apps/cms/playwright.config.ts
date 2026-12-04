import { defineConfig, devices } from '@playwright/test';

const baseURL = process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:3000';
const isCI = Boolean(process.env.CI);

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.ts',
  globalSetup: './tests/helpers/gateway-stub.global-setup.ts',
  fullyParallel: true,
  forbidOnly: isCI,
  retries: isCI ? 2 : 0,
  use: {
    baseURL,
    trace: 'on-first-retry',
    // CI sets PLAYWRIGHT_VIDEO=on to record every spec; the recordings are published to GitHub Pages and a release.
    video: process.env.PLAYWRIGHT_VIDEO === 'on' ? { mode: 'on', size: { width: 1280, height: 720 } } : 'off',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  ...(process.env.PLAYWRIGHT_SKIP_WEBSERVER
    ? {}
    : {
        webServer: {
          command: 'pnpm start',
          url: baseURL,
          reuseExistingServer: !isCI,
        },
      }),
});
