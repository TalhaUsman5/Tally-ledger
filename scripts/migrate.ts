import { loadConfig } from '../src/config.js';
import { runMigrations } from '../src/db/migrate.js';

const applied = await runMigrations(loadConfig().databaseUrl);
console.log(applied.length ? `applied: ${applied.join(', ')}` : 'database is up to date');
