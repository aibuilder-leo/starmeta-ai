import { defineConfig } from '@playwright/test';

const configuredPort = process.env.STARMATE_UI_TEST_PORT;
const port = configuredPort ? Number(configuredPort) : 5173;
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid STARMATE_UI_TEST_PORT');
const baseURL = `http://127.0.0.1:${port}`;

/** v3 UI regression with synthetic RD API responses. */
export default defineConfig({
  testDir: './e2e',
  testMatch: ['**/web-check.spec.ts', '**/rd-v3-goals.spec.ts', '**/rd-v3-discovery.spec.ts', '**/rd-v3-briefing.spec.ts', '**/rd-v3-intake.spec.ts', '**/rd-v3-scenarios.spec.ts', '**/rd-v3-replay.spec.ts', '**/rd-v3-card-acceptance.spec.ts', '**/rd-v3-mentions.spec.ts', '**/rd-v3-team-room.spec.ts', '**/rd-v3-shell.spec.ts', '**/rd-v3-chat.spec.ts', '**/rd-v3.spec.ts', '**/rd-v3-work.spec.ts', '**/rd-v3-admin.spec.ts', '**/rd-v3-project-verify.spec.ts', '**/p1-workbench.spec.ts'],
  timeout: 60_000,
  workers: 1,
  use: { baseURL, viewport: { width: 1440, height: 900 } },
  webServer: {
    command: configuredPort ? `pnpm exec vite --host 127.0.0.1 --port ${port} --strictPort` : 'pnpm dev',
    url: baseURL,
    reuseExistingServer: !configuredPort,
    timeout: 60_000,
  },
  reporter: [['list']],
  outputDir: 'test-results',
});
