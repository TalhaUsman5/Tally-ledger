import { loadConfig } from '../src/config.js';
import { runMigrations } from '../src/db/migrate.js';

// Migrations hold a session-level advisory lock, so they need a direct
// connection, not a transaction pooler (Neon's DATABASE_URL is pooled).
const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL_UNPOOLED || loadConfig().databaseUrl;
const applied = await runMigrations(url);
console.log(applied.length ? `applied: ${applied.join(', ')}` : 'database is up to date');
