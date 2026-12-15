import { defineConfig } from '@playwright/test';
const port = Number(process.env.DEMO_PORT ?? 4173);
const baseURL = 'http://127.0.0.1:' + port;

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.spec.ts',
  forbidOnly: true,
  use: { baseURL, viewport: { width: 1366, height: 880 }, trace: 'off', screenshot: 'off' },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    { name: 'webkit', use: { browserName: 'webkit' } },
  ],
  webServer: {
    command: 'node tests/serve.mjs',
    url: baseURL,
    reuseExistingServer: false,
    timeout: 15000,
  },
  reporter: 'list',
  workers: 2,
});
