import { defineConfig, devices } from '@playwright/test';
import { chipsStorageState } from './helpers';
import { E2E_RUN, isCI } from './ports';

const appUrl = process.env.E2E_APP_URL;
if (appUrl && !process.env.E2E_BACKEND_URL) throw new Error('E2E_APP_URL and E2E_BACKEND_URL are both needed for hosted runs');

const backendUrl = `http://localhost:${E2E_RUN.backendPort}`;
const appLocalUrl = `http://localhost:${E2E_RUN.appPort}`;

export default defineConfig({
  testDir: '.',
  testIgnore: ['carryover/**', 'rbac/**', 'capture/**', '*.test.ts'],
  globalTeardown: appUrl ? undefined : './global-teardown.ts',
  workers: 1,
  // A hosted run crosses the internet to the shared demo backend for sign-in, sync and every sale; its showcase catalogue (about 35 products, #227) syncs in seconds, so the 5 minutes is network headroom, not catalogue size.
  timeout: appUrl ? 5 * 60_000 : 90_000,
  expect: { timeout: 30_000 },
  reporter: isCI() ? [['list'], ['html', { open: 'never' }]] : 'list',
  // Reduced motion: TallyUI shows sheets and dialogs at rest, so a click right after one opens cannot land on a moving button (#914, #988).
  // storageState: a stored chips choice (D3), so specs written on the chips start keep it; a new device opens on category tiles.
  use: { baseURL: appUrl || appLocalUrl, trace: isCI() ? 'retain-on-failure' : 'on-first-retry', reducedMotion: 'reduce', storageState: chipsStorageState(appUrl || appLocalUrl) },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  // Reuse only on request (E2E_REUSE=1, never in CI), since a reused server may be built from
  // older code; the derived ports and database are unique to this checkout, so it is always its own.
  webServer: appUrl ? undefined : [
    {
      command: 'node e2e/server-watchdog.mjs & bash e2e/store/start.sh', cwd: '..',
      url: `${backendUrl}/health`, timeout: 600_000,
      reuseExistingServer: !isCI() && process.env.E2E_REUSE === '1',
      env: {
        E2E_BACKEND_PORT: String(E2E_RUN.backendPort),
        E2E_APP_PORT: String(E2E_RUN.appPort),
        E2E_DATABASE: E2E_RUN.database,
        E2E_RUNNER_PID: String(process.pid),
      },
    },
    {
      command: `node e2e/server-watchdog.mjs & EXPO_PUBLIC_MEDUSA_URL=${backendUrl} EXPO_PUBLIC_E2E_DEBUG=1 EXPO_PUBLIC_DEMO=1 CI=1 EXPO_NO_TELEMETRY=1 pnpm --filter @medusapos/expo build:web --clear && node e2e/serve.mjs`,
      cwd: '..', url: appLocalUrl, timeout: 300_000,
      reuseExistingServer: !isCI() && process.env.E2E_REUSE === '1',
      env: { E2E_APP_PORT: String(E2E_RUN.appPort), E2E_RUNNER_PID: String(process.pid) },
    },
  ],
});
