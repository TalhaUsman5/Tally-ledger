/** Read-only connectivity check: which server and database the env points at, and the schema state. Prints no credentials. */
import { Client } from 'pg';

for (const name of ['DATABASE_URL', 'DATABASE_URL_UNPOOLED', 'MIGRATION_DATABASE_URL']) {
  const url = process.env[name];
  if (!url) continue;
  const client = new Client({ connectionString: url });
  try {
    await client.connect();
    const { rows } = await client.query<{ version: string; db: string; migrations: string | null }>(
      `SELECT split_part(version(), ' ', 2) AS version, current_database() AS db,
              (SELECT string_agg(name, ', ' ORDER BY name) FROM schema_migrations) AS migrations`,
    ).catch(async () => client.query(`SELECT split_part(version(), ' ', 2) AS version, current_database() AS db, NULL AS migrations`));
    const r = rows[0]!;
    console.log(`${name}: ok · Postgres ${r.version} · ${r.db} @ ${new URL(url).hostname.split('.').slice(1, 3).join('.')} · migrations: ${r.migrations ?? 'none yet'}`);
  } catch (err) {
    console.log(`${name}: FAILED · ${(err as Error).message}`);
  } finally {
    await client.end().catch(() => undefined);
  }
}
