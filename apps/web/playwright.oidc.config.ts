import { defineConfig } from '@playwright/test';

const port = Number(process.env.STARMATE_UI_TEST_PORT ?? 5296);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid STARMATE_UI_TEST_PORT');
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './e2e',
  testMatch: ['**/p1-auth-browser.spec.ts', '**/p1-delivery-review.spec.ts', '**/p1-project-integrations.spec.ts'],
  timeout: 60_000,
  workers: 1,
  use: { baseURL },
  webServer: {
    command: `pnpm exec vite --host 127.0.0.1 --port ${port} --strictPort`,
    url: baseURL,
    env: { VITE_RD_AUTH_MODE: 'oidc' },
    timeout: 60_000,
  },
  reporter: [['list']],
  outputDir: '../../.local/p1-auth-browser-test-results',
});
