import { loadConfig, migrationUrl } from '../src/config.js';
import { runMigrations } from '../src/db/migrate.js';

// Migrations hold a session-level advisory lock, so they need a direct
// connection, not a transaction pooler (Neon's DATABASE_URL is pooled).
const url = migrationUrl(loadConfig());
const applied = await runMigrations(url);
console.log(applied.length ? `applied: ${applied.join(', ')}` : 'database is up to date');
