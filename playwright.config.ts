import { defineConfig } from '@playwright/test';

// E2E runs against a dev server on port 3100 using the disposable local nappr_e2e database
// (synthetic demo data only, fixture research provider). Never point this at private data.
export const E2E = {
  port: 3100,
  origin: 'http://localhost:3100',
  databaseUrl: process.env.E2E_DATABASE_URL ?? 'postgres://postgres@localhost:54329/nappr_e2e',
  password: 'e2e-local-password',
  secret: 'e2e-internal-job-secret-not-a-real-secret',
};

export default defineConfig({
  testDir: 'tests/e2e',
  workers: 1,
  fullyParallel: false,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  globalSetup: './tests/e2e/global-setup.ts',
  reporter: [['list']],
  use: { baseURL: E2E.origin, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  webServer: {
    command: `npx next dev -p ${E2E.port}`,
    url: `${E2E.origin}/login`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    env: {
      DATABASE_URL: E2E.databaseUrl,
      APP_ORIGIN: E2E.origin,
      APP_MODE: 'demo',
      LIVE_RESEARCH_ENABLED: 'false',
      SCHEDULED_REFRESH_ENABLED: 'false',
      INTERNAL_JOB_SECRET: E2E.secret,
      LOCAL_AUTH_PASSWORD: E2E.password,
      NEXT_PUBLIC_SUPABASE_URL: '',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: '',
      STRING_AI_API_KEY: '',
      ANTHROPIC_API_KEY: '',
    },
  },
});
