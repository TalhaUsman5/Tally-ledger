import { setTimeout as sleep } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import { DatabaseError, Pool, types, type PoolClient } from 'pg';
import { currentContext } from '../common/context.js';

// int8 → bigint. Money must never pass through a JS number.
types.setTypeParser(types.builtins.INT8, (value: string) => BigInt(value));

/**
 * Thin query helper over a pool or a transaction client. Services take a `Sql`
 * so they can run either standalone or inside a caller's transaction.
 */
/** What a service needs to run queries: a pool, a transaction, or a tenant scope. */
export type Queryable = Pick<Sql, 'many' | 'maybeOne' | 'one' | 'exec'>;

export class Sql {
  constructor(private readonly runner: Pool | PoolClient) {}

  async many<T>(text: string, params: readonly unknown[] = []): Promise<T[]> {
    const result = await (this.runner as Pool).query(text, params as unknown[]);
    return result.rows as T[];
  }

  async maybeOne<T>(text: string, params: readonly unknown[] = []): Promise<T | null> {
    const rows = await this.many<T>(text, params);
    return rows[0] ?? null;
  }

  async one<T>(text: string, params: readonly unknown[] = []): Promise<T> {
    const row = await this.maybeOne<T>(text, params);
    if (row === null) throw new Error(`Expected one row, got none: ${text.slice(0, 80)}`);
    return row;
  }

  async exec(text: string, params: readonly unknown[] = []): Promise<number> {
    const result = await (this.runner as Pool).query(text, params as unknown[]);
    return result.rowCount ?? 0;
  }
}

/**
 * BEGIN, plus the request id or job run this transaction serves, as the
 * transaction-local setting app.context. Triggers read it to say who made a
 * change (status_transitions.context). One round trip: the value is inlined,
 * so it is escaped here (request ids are validated on the way in, too).
 */
function begin(tenantId?: string): string {
  const ctx = currentContext();
  const tag = ctx.requestId ? `request:${ctx.requestId}` : ctx.job ? `job:${ctx.job}:${ctx.runId ?? ''}` : '';
  const parts = ['BEGIN'];
  if (tenantId !== undefined) {
    // Row-level security (migrations/006): as ledger_tenant, every query sees and
    // writes only this tenant's rows, whatever its WHERE clause says.
    if (!UUID.test(tenantId)) throw new Error('tenant id must be a uuid');
    parts.push(`SET LOCAL ROLE ${TENANT_ROLE}`, `SELECT set_config('app.tenant_id', '${tenantId}', true)`);
  }
  if (tag) parts.push(`SELECT set_config('app.context', '${tag.replaceAll("'", "''").replaceAll('\\', '')}', true)`);
  return parts.join('; ');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The database role that row-level security policies apply to (migrations/006). */
export const TENANT_ROLE = 'ledger_tenant';

// serialization_failure, deadlock_detected: safe to retry the whole transaction.
const RETRYABLE_SQLSTATES = new Set(['40001', '40P01']);

export function isRetryable(err: unknown): boolean {
  return err instanceof DatabaseError && err.code !== undefined && RETRYABLE_SQLSTATES.has(err.code);
}

export class Database {
  private readonly logger = new Logger(Database.name);
  readonly pool: Pool;
  readonly sql: Sql;

  constructor(connectionString: string, max = 20) {
    this.pool = new Pool({ connectionString, max });
    // An idle pooled connection that drops (network blip, Neon scaling to zero,
    // a proxy timeout) emits 'error' on the pool. Unhandled, Node treats that as
    // fatal and kills the process. The pool already discards the dead client and
    // opens a new one on demand, so logging is all that's needed.
    this.pool.on('error', (err) => this.logger.warn(`idle connection dropped: ${err.message}`));
    this.sql = new Sql(this.pool);
  }

  /**
   * Runs `fn` in a READ COMMITTED transaction. Correctness comes from explicit
   * row locks (SELECT … FOR UPDATE) and constraints, not the isolation level.
   * Deadlocks and serialization failures are retried with jitter, so `fn` must
   * have no side effects outside the database.
   */
  async tx<T>(fn: (sql: Sql) => Promise<T>, opts: { retries?: number; tenantId?: string } = {}): Promise<T> {
    const retries = opts.retries ?? 3;
    for (let attempt = 0; ; attempt++) {
      const client = await this.pool.connect();
      try {
        await client.query(begin(opts.tenantId));
        const result = await fn(new Sql(client));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (attempt < retries && isRetryable(err)) {
          await sleep(10 * 2 ** attempt + Math.random() * 25);
          continue;
        }
        throw err;
      } finally {
        client.release();
      }
    }
  }

  /**
   * Queries confined to one tenant by row-level security. Each call is its own
   * transaction; to run several statements together use tx(fn, { tenantId }).
   */
  tenant(tenantId: string): Queryable {
    const run = <T>(fn: (sql: Sql) => Promise<T>) => this.tx(fn, { tenantId });
    return {
      many: (text, params) => run((sql) => sql.many(text, params)),
      maybeOne: (text, params) => run((sql) => sql.maybeOne(text, params)),
      one: (text, params) => run((sql) => sql.one(text, params)),
      exec: (text, params) => run((sql) => sql.exec(text, params)),
    };
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
