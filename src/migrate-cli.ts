/**
 * Release step: `node dist/migrate-cli.js`. Run it once per deploy, before the
 * new API version takes traffic. Migrations are additive and the runner holds
 * an advisory lock, so two release jobs racing each other is harmless.
 */
import { runMigrations } from './db/migrate.js';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}
const applied = await runMigrations(url);
console.log(applied.length ? `applied: ${applied.join(', ')}` : 'schema up to date');
