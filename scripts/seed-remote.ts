/**
 * Seeds a remote database (e.g. Neon) with the demo data quickly and atomically.
 *
 *   export LEDGER_API_KEY=...        # the key the web app will use
 *   npm run neon:seed-fast
 *
 * Running the seed scripts directly against a remote database costs one network
 * round trip per query: about 40 minutes from Lagos to Frankfurt, and a dropped
 * connection loses the run. Instead this:
 *
 *   1. builds the demo database in the local Docker Postgres (`npm run db:up`),
 *      through the same ledger code and invariants, in seconds;
 *   2. streams a dump of it to the target inside ONE transaction that replaces
 *      the target's schema. A dropped connection rolls everything back.
 *
 * It refuses to replace a target that already has ledger entries, so it can only
 * ever overwrite an empty (or never-seeded) database.
 */
import { spawn, spawnSync } from 'node:child_process';
import pg from 'pg';

const BUILD_DB = 'tally_seed_build';
const LOCAL = `postgres://ledger:ledger@localhost:5433/${BUILD_DB}`;

function fail(message: string): never {
  console.error(`\n✗ ${message}`);
  process.exit(1);
}

function run(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; input?: string } = {}): string {
  const r = spawnSync(cmd, args, { env: opts.env ?? process.env, input: opts.input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) fail(`${cmd} ${args.slice(0, 3).join(' ')} failed:\n${(r.stderr || r.stdout || '').trim().slice(-1500)}`);
  return r.stdout;
}

const target = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL_UNPOOLED;
if (!target) fail('Set DATABASE_URL_UNPOOLED (or MIGRATION_DATABASE_URL) to the target\'s direct, non-pooled connection string.');
const key = process.env.LEDGER_API_KEY;
if (!key || key.length < 24) fail('Export LEDGER_API_KEY (24+ characters) first: it is the key the web app will use.');

// 0. Safety: never replace a database that holds ledger history.
const check = new pg.Client({ connectionString: target });
await check.connect();
const { rows } = await check.query<{ journals: string | null }>(
  `SELECT CASE WHEN to_regclass('public.journal_entries') IS NULL THEN NULL
               ELSE (SELECT count(*) FROM journal_entries)::text END AS journals`,
);
await check.end();
if (rows[0]!.journals !== null && rows[0]!.journals !== '0' && !process.argv.includes('--force')) {
  fail(`The target already has ${rows[0]!.journals} ledger entries. Refusing to replace it (pass --force if you really mean to).`);
}

// 1. Build the demo database locally, through the normal seed scripts.
const container = run('docker', ['compose', 'ps', '-q', 'postgres']).trim();
if (!container) fail('Local Postgres is not running: start it with "npm run db:up".');
const psqlLocal = (sql: string) => run('docker', ['exec', container, 'psql', '-U', 'ledger', '-d', 'postgres', '-qc', sql]);
psqlLocal(`DROP DATABASE IF EXISTS ${BUILD_DB}`);
psqlLocal(`CREATE DATABASE ${BUILD_DB}`);
try {
  const env = { ...process.env, DATABASE_URL: LOCAL, MIGRATION_DATABASE_URL: LOCAL };
  console.log('Building the demo data locally…');
  for (const script of ['migrate', 'seed', 'seed-demo', 'seed-users']) {
    process.stdout.write(`  ${script}… `);
    run(process.execPath, ['--import', 'tsx', `scripts/${script}.ts`], { env });
    console.log('done');
  }

  // 2. Dump it and replace the target's schema in one transaction.
  const dump = run('docker', ['exec', container, 'pg_dump', '-U', 'ledger', '--no-owner', '--no-privileges', '-d', BUILD_DB]);
  console.log(`Uploading ${(dump.length / 1024 / 1024).toFixed(1)} MB in one transaction…`);
  const script = `SET lock_timeout = '15s';\nDROP SCHEMA public CASCADE;\nCREATE SCHEMA public;\n${dump}`;
  // libpq inside the container verifies Neon's certificate against the system CA store.
  // SEED_TARGET_IN_CONTAINER: the same target as seen from inside the container (tests only).
  const url = new URL(process.env.SEED_TARGET_IN_CONTAINER ?? target);
  if (url.searchParams.get('sslmode')?.startsWith('verify')) url.searchParams.set('sslrootcert', 'system');
  await new Promise<void>((resolve) => {
    const p = spawn('docker', ['exec', '-i', '-e', 'TARGET_URL', container, 'sh', '-c',
      'psql "$TARGET_URL" --single-transaction -v ON_ERROR_STOP=1 -q -o /dev/null'], {
      env: { ...process.env, TARGET_URL: url.toString() },
      stdio: ['pipe', 'inherit', 'pipe'],
    });
    let stderr = '';
    p.stderr.on('data', (d) => (stderr += d));
    p.on('close', (code) => {
      if (code !== 0) fail(`Upload failed and was rolled back; the target is unchanged.\n${stderr.trim().slice(-1500)}`);
      resolve();
    });
    p.stdin.end(script);
  });
} finally {
  spawnSync('docker', ['exec', container, 'psql', '-U', 'ledger', '-d', 'postgres', '-qc', `DROP DATABASE IF EXISTS ${BUILD_DB}`]);
}

// 3. Show what landed.
const done = new pg.Client({ connectionString: target });
await done.connect();
const counts = (await done.query(
  `SELECT (SELECT count(*) FROM vendors) AS vendors, (SELECT count(*) FROM journal_entries) AS journals,
          (SELECT count(*) FROM postings) AS postings, (SELECT count(*) FROM users) AS users`,
)).rows[0];
await done.end();
console.log(`✓ Seeded: ${counts.vendors} vendors, ${counts.journals} journal entries, ${counts.postings} postings, ${counts.users} users.`);
