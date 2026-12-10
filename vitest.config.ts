import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.spec.ts', 'test/**/*.spec.ts'],
    globalSetup: ['./test/global-setup.ts'],
    // Every test creates its own tenant, so files could share the database in
    // parallel; they run one at a time so the concurrency tests get the pool.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    env: {
      DATABASE_URL: process.env.DATABASE_URL_TEST ?? 'postgres://ledger:ledger@localhost:5433/ledger_test',
      PAYSTACK_MODE: 'fake',
      JOBS_ENABLED: 'false',
      PUSH_MODE: 'fake',
      REDIS_URL: process.env.REDIS_URL_TEST ?? 'redis://localhost:6380/1',
    },
  },
});
