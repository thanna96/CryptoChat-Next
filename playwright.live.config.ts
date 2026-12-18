import { defineConfig } from '@playwright/test';

// The functioning local build, end to end: the live web export served by the real service with
// a disposable PostgreSQL cluster per worker. Synthetic people, loopback only.
export default defineConfig({
  testDir: './tests/live',
  testMatch: '**/*.live.ts',
  globalSetup: './tests/live/global-setup.ts',
  forbidOnly: true,
  timeout: 240_000,
  expect: { timeout: 20_000 },
  use: { viewport: { width: 1280, height: 860 }, trace: 'off', screenshot: 'only-on-failure' },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    { name: 'webkit', use: { browserName: 'webkit' } },
  ],
  reporter: 'list',
  workers: 2,
});
