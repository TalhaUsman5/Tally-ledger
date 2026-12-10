import { Redis } from 'ioredis';
import { Client } from 'pg';
import { runMigrations } from '../src/db/migrate.js';

export const TEST_DATABASE_URL =
  process.env.DATABASE_URL_TEST ?? 'postgres://ledger:ledger@localhost:5433/ledger_test';

/** Rebuilds the test database from the migrations once per test run. */
export default async function setup(): Promise<void> {
  const client = new Client({ connectionString: TEST_DATABASE_URL });
  try {
    await client.connect();
  } catch (err) {
    throw new Error(
      `Cannot reach the test database at ${TEST_DATABASE_URL}. Start it with "npm run db:up".\n${(err as Error).message}`,
    );
  }
  await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await client.end();
  await runMigrations(TEST_DATABASE_URL);

  // Rate-limit windows outlive a test run; start each run with empty counters.
  const redis = new Redis(process.env.REDIS_URL_TEST ?? 'redis://localhost:6380/1', { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await redis.connect();
    await redis.flushdb();
  } catch (err) {
    throw new Error(`Cannot reach the test Redis. Start it with "npm run db:up".\n${(err as Error).message}`);
  } finally {
    redis.disconnect();
  }
}
