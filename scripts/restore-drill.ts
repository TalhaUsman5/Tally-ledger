/**
 * Restore drills: bring a backup back, then prove what came back is right.
 *
 *   npm run drill:local   pg_dump of the local database → a new database → checked → dropped
 *   npm run drill:neon    Neon point-in-time restore: a branch of production as it was
 *                         DRILL_MINUTES ago (default 10) → checked → deleted
 *
 * Checked means:
 *   1. the same migrations as the source;
 *   2. every reconciliation check passes for every tenant: the books balance,
 *      cached balances match their postings, audit chains are unbroken;
 *   3. it is the same history as the source, not a lookalike.
 *      local: the copy's fingerprint (row counts, posting totals, audit heads)
 *             equals the source's, read in the very snapshot pg_dump used
 *             (pg_export_snapshot), so writes during the drill don't matter;
 *      neon:  each tenant's last audit event in the copy is in production's
 *             chain with the same hash, and nothing in the copy is newer than
 *             the restore point.
 * It prints the time each step took (the recovery time) and never prints a
 * connection string. Flags: --keep leaves the copy in place for a look around.
 * Where port 5432 is blocked, DRILL_DRIVER=ws connects to Neon over a WebSocket.
 */
import 'reflect-metadata';
import { execFileSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { Database, Sql } from '../src/db/database.js';
import { ReconService } from '../src/recon/recon.service.js';

type Rows = Record<string, unknown>[];
interface Conn {
  query(text: string, params?: unknown[]): Promise<{ rows: Rows }>;
  end(): Promise<void>;
}

const mode = process.argv[2];
const keep = process.argv.includes('--keep');
const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);

const timings: [string, number][] = [];
async function timed<T>(label: string, fn: () => Promise<T> | T): Promise<T> {
  const started = performance.now();
  process.stdout.write(`  ${label}… `);
  const result = await fn();
  const ms = performance.now() - started;
  timings.push([label, ms]);
  console.log(`${(ms / 1000).toFixed(1)}s`);
  return result;
}

async function connect(url: string): Promise<Conn> {
  if (process.env.DRILL_DRIVER === 'ws') {
    const { Pool, neonConfig, types } = await import('@neondatabase/serverless');
    const { default: ws } = await import('ws');
    neonConfig.webSocketConstructor = ws;
    // The same int8 → bigint parsing the app sets on pg (src/db/database.ts): recon compares bigints.
    types.setTypeParser(20 /* int8 */, (value: string) => BigInt(value));
    return quiet(new Pool({ connectionString: url, max: 4 }));
  }
  return quiet(new pg.Pool({ connectionString: url, max: 4 }));
}

/**
 * An idle connection that the server drops (Neon closes them when a branch is
 * deleted) emits 'error' on the pool; with no listener Node exits and prints the
 * client, connection string included. Say only what happened.
 */
let closing = false;
function quiet(pool: { on(event: 'error', fn: (err: Error) => void): unknown }): Conn {
  pool.on('error', (err) => closing || console.log(`    (a pooled connection closed: ${describe(err)})`));
  return pool as unknown as Conn;
}

/** What must be identical between a database and its restored copy. Every value is text, so drivers can't disagree. */
async function fingerprint(db: Pick<Conn, 'query'>) {
  const tables = (
    await db.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`)
  ).rows.map((r) => String(r.table_name));
  const counts = (await db.query(tables.map((t) => `SELECT '${t}' AS t, count(*)::text AS n FROM "${t}"`).join(' UNION ALL ') + ' ORDER BY 1')).rows;
  const postings = (
    await db.query(`SELECT currency, count(*)::text AS n, sum(amount)::text AS net, sum(abs(amount))::text AS gross FROM postings GROUP BY 1 ORDER BY 1`)
  ).rows;
  const auditHeads = (
    await db.query(
      `SELECT DISTINCT ON (tenant_id) tenant_id::text, seq::text, encode(hash, 'hex') AS hash FROM audit_events ORDER BY tenant_id, seq DESC`,
    )
  ).rows;
  const migrations = (await db.query(`SELECT name FROM schema_migrations ORDER BY name`)).rows.map((r) => String(r.name));
  const value = { migrations, counts, postings, auditHeads };
  const digest = createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
  return { ...value, digest };
}

/** Every reconciliation check for every tenant, on the copy. */
async function reconcile(conn: Conn): Promise<{ tenants: number; checks: number; failed: string[] }> {
  const recon = new ReconService({ sql: new Sql(conn as unknown as pg.Pool) } as unknown as Database);
  const tenants = (await conn.query(`SELECT id::text FROM tenants ORDER BY created_at`)).rows.map((r) => String(r.id));
  const failed: string[] = [];
  let checks = 0;
  for (const tenantId of tenants) {
    const report = await recon.run(tenantId);
    checks += report.checks.length;
    for (const c of report.checks) if (!c.ok) failed.push(`${tenantId.slice(0, 8)} ${c.name}: ${JSON.stringify(c.breaks).slice(0, 200)}`);
  }
  return { tenants: tenants.length, checks, failed };
}

const problems: string[] = [];
const expect = (ok: boolean, what: string) => {
  console.log(`  ${ok ? '✓' : '✗'} ${what}`);
  if (!ok) problems.push(what);
};

async function verifyReconciliation(conn: Conn) {
  const r = await timed('reconciliation on the copy', () => reconcile(conn));
  for (const f of r.failed) console.log(`    ${f}`);
  expect(r.failed.length === 0, `${r.checks} reconciliation checks pass across ${r.tenants} tenant(s)`);
}

// ---------------------------------------------------------------- local

async function drillLocal() {
  const sourceUrl = process.env.DATABASE_URL ?? 'postgres://ledger:ledger@localhost:5433/ledger';
  const container = process.env.DRILL_PG_CONTAINER ?? 'fintech-postgres-1';
  const src = new URL(sourceUrl);
  const user = decodeURIComponent(src.username);
  const dbName = src.pathname.slice(1);
  const copyName = `${dbName}_drill_${stamp}`;
  const dumpFile = `/tmp/${copyName}.dump`;
  const pgIn = (...args: string[]) => execFileSync('docker', ['exec', container, ...args], { stdio: ['ignore', 'pipe', 'inherit'] }).toString().trim();

  console.log(`Restore drill: ${dbName} → pg_dump → ${copyName} (container ${container})\n`);
  const source = new pg.Client({ connectionString: sourceUrl });
  await source.connect();
  let copy: Conn | undefined;
  let created = false;
  try {
    // Hold one snapshot open: the fingerprint and pg_dump read exactly the same data.
    await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const snapshot = String((await source.query('SELECT pg_export_snapshot() AS s')).rows[0]!.s);
    const expected = await timed('fingerprint the source', () => fingerprint(source));
    await timed('pg_dump (custom format)', () => pgIn('pg_dump', '-U', user, '-d', dbName, '-Fc', `--snapshot=${snapshot}`, '-f', dumpFile));
    await source.query('COMMIT');
    const size = Number(pgIn('stat', '-c', '%s', dumpFile));

    const started = performance.now();
    await timed('create an empty database', () => source.query(`CREATE DATABASE "${copyName}"`));
    created = true;
    await timed('pg_restore', () => pgIn('pg_restore', '-U', user, '-d', copyName, '--exit-on-error', '-j', '4', dumpFile));
    const restoreMs = performance.now() - started;

    const copyUrl = new URL(sourceUrl);
    copyUrl.pathname = `/${copyName}`;
    copy = await connect(copyUrl.toString());
    const actual = await timed('fingerprint the copy', () => fingerprint(copy!));

    console.log('\nChecks');
    expect(actual.migrations.join() === expected.migrations.join(), `same ${expected.migrations.length} migrations`);
    expect(actual.digest === expected.digest, `fingerprint matches the snapshot dumped (${expected.digest}: ${expected.counts.length} tables, ${expected.postings.reduce((n, p) => n + Number(p.n), 0)} postings, ${expected.auditHeads.length} audit chain head(s))`);
    if (actual.digest !== expected.digest) diff(expected, actual);
    await verifyReconciliation(copy);

    console.log(`\nDump ${(size / 1024 / 1024).toFixed(1)} MiB; restored and usable in ${(restoreMs / 1000).toFixed(1)}s.`);
  } finally {
    await copy?.end();
    if (created && !keep) {
      await source.query(`DROP DATABASE IF EXISTS "${copyName}" WITH (FORCE)`);
      console.log(`Dropped ${copyName}.`);
    } else if (created) console.log(`Kept ${copyName} (--keep).`);
    pgIn('rm', '-f', dumpFile);
    await source.end();
  }
}

function diff(a: Awaited<ReturnType<typeof fingerprint>>, b: Awaited<ReturnType<typeof fingerprint>>) {
  for (const key of ['counts', 'postings', 'auditHeads'] as const) {
    const left = a[key].map((r) => JSON.stringify(r));
    const right = new Set(b[key].map((r) => JSON.stringify(r)));
    for (const row of left) if (!right.has(row)) console.log(`    ${key}: source ${row} not in the copy`);
  }
}

// ---------------------------------------------------------------- neon

/** A new branch's compute can refuse connections for a few seconds while it starts. */
async function untilReady(conn: Conn, timeoutMs = 60_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      await conn.query('SELECT 1');
      return;
    } catch (err) {
      if (Date.now() > until) throw err;
      await new Promise((r) => setTimeout(r, 2_000));
    }
  }
}

/** What went wrong, without the object: driver errors carry their pool config, password included. */
function describe(err: unknown): string {
  const text = err instanceof Error ? err.message : typeof err === 'object' && err ? `${err.constructor?.name ?? 'error'} ${String((err as { type?: unknown }).type ?? '')}`.trim() : String(err);
  return text.replace(/postgres(ql)?:\/\/\S+/g, 'postgres://…');
}

function neonctl(args: string[]): string {
  // Credentials come from `neonctl auth` or NEON_API_KEY. The output can hold a password: never print it.
  // One command line through the shell, so npx resolves on Windows too; every argument is ours and quoted.
  const line = ['npx', '-y', 'neonctl@9.16.2', ...args].map((a) => (/^[\w@.:/=-]+$/.test(a) ? a : `"${a.replaceAll('"', '')}"`)).join(' ');
  return execSync(line, { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
}

async function drillNeon() {
  const prodUrl = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
  if (!prodUrl) throw new Error('DATABASE_URL (or DATABASE_URL_UNPOOLED) must point at the Neon production branch');
  const project = process.env.NEON_PROJECT_ID ?? JSON.parse(readFileSync('.neon', 'utf8')).projectId;
  const minutes = Number(process.env.DRILL_MINUTES ?? 10);
  const at = new Date(Date.now() - minutes * 60_000);
  at.setMilliseconds(0);
  const role = decodeURIComponent(new URL(prodUrl).username);
  const database = new URL(prodUrl).pathname.slice(1);
  const name = `drill-${stamp}`;

  console.log(`Restore drill: Neon project ${project}, production as of ${at.toISOString()} (${minutes} min ago) → branch ${name}\n`);
  let branchId: string | undefined;
  let copy: Conn | undefined;
  const prod = await connect(prodUrl);
  try {
    const created = await timed('create a branch at the restore point', () =>
      JSON.parse(neonctl(['branches', 'create', '--project-id', project, '--name', name, '--parent', at.toISOString(), '--output', 'json'])),
    );
    branchId = created.branch.id as string;
    const copyUrl = neonctl(['connection-string', branchId, '--project-id', project, '--role-name', role, '--database-name', database]);
    copy = await connect(copyUrl);
    await timed('first query (compute starts)', () => untilReady(copy!));

    const restored = await timed('fingerprint the copy', () => fingerprint(copy!));
    const live = await fingerprint(prod);

    console.log('\nChecks');
    expect(
      restored.migrations.every((m) => live.migrations.includes(m)),
      `${restored.migrations.length} migrations, all of them in production (${live.migrations.length})`,
    );
    let heads = 0;
    for (const h of restored.auditHeads) {
      const same = await prod.query(`SELECT encode(hash, 'hex') AS hash FROM audit_events WHERE tenant_id = $1 AND seq = $2`, [h.tenant_id, h.seq]);
      if (same.rows[0]?.hash === h.hash) heads++;
      else console.log(`    tenant ${String(h.tenant_id).slice(0, 8)}: event ${h.seq} differs from production`);
    }
    if (restored.auditHeads.length === 0) console.log('    (no audit events in the copy to compare)');
    else expect(heads === restored.auditHeads.length, `each tenant's last audit event is in production's chain with the same hash (${heads} of ${restored.auditHeads.length})`);
    const newest = (await copy.query(`SELECT max(created_at) AS at FROM journal_entries`)).rows[0]!.at as Date | null;
    expect(!newest || newest.getTime() <= at.getTime() + 1_000, `nothing newer than the restore point (latest journal ${newest?.toISOString() ?? 'none'})`);
    const postings = (n: typeof live) => n.postings.reduce((s, p) => s + Number(p.n), 0);
    console.log(`    copy: ${postings(restored)} postings; production now: ${postings(live)}`);
    await verifyReconciliation(copy);

    const rto = timings.filter(([l]) => l.startsWith('create') || l.startsWith('first')).reduce((s, [, ms]) => s + ms, 0);
    console.log(`\nRestored and answering queries in ${(rto / 1000).toFixed(1)}s.`);
  } finally {
    closing = true;
    await copy?.end();
    await prod.end();
    if (branchId && !keep) {
      await timed(`delete branch ${name}`, () => neonctl(['branches', 'delete', branchId!, '--project-id', project]));
    } else if (branchId) console.log(`Kept branch ${name} (--keep): delete it when done.`);
  }
}

// ----------------------------------------------------------------

if (mode !== 'local' && mode !== 'neon') {
  console.error('usage: restore-drill.ts local|neon [--keep]');
  process.exit(2);
}
try {
  await (mode === 'local' ? drillLocal() : drillNeon());
} catch (err) {
  console.error(`\nDRILL ERROR: ${describe(err)}`);
  process.exit(1);
}

if (problems.length) {
  console.log(`\nDRILL FAILED: ${problems.length} check(s) did not pass.`);
  process.exit(1);
}
console.log('\nDrill passed.');
