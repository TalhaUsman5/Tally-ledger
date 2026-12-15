/**
 * Where the fake Paystack keeps its state.
 *
 * In memory for tests: each test file gets its own fake, so files running in
 * parallel never see each other's accounts or faults. In Postgres for the app:
 * the API and a separate worker then share one fake, as they'd share the real
 * Paystack, and a restart (Render's free tier sleeps) doesn't forget the
 * charges that buyers are part-way through paying.
 *
 * Records are stored as text through one codec in both stores, so tests run the
 * same encoding the app does. Bigints and Dates survive the round trip.
 */
export type FakeKind = 'charge' | 'transfer' | 'refund' | 'dispute' | 'settlement' | 'settled' | 'account';

export interface FakeStore {
  /** Adds a record. False, and nothing changes, when one with this id exists. */
  add(kind: FakeKind, id: string, value: object): Promise<boolean>;
  /** Adds or replaces a record. */
  put(kind: FakeKind, id: string, value: object): Promise<void>;
  get<T>(kind: FakeKind, id: string): Promise<T | null>;
  /**
   * Read-modify-write, atomic against other writers. `fn` edits the record in
   * place; if it throws, nothing is saved. Null when there's no such record.
   */
  change<T>(kind: FakeKind, id: string, fn: (value: T) => void): Promise<T | null>;
  /** Every record of a kind, oldest first. */
  list<T>(kind: FakeKind): Promise<Array<{ id: string; value: T }>>;
  /** Runs `fn` while no other exclusive section (in any process) runs. */
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
}

export function encode(value: unknown): string {
  return JSON.stringify(value, function (this: Record<string, unknown>, key, v: unknown) {
    const raw = this[key];
    if (typeof v === 'bigint') return { $n: v.toString() };
    if (raw instanceof Date) return { $d: raw.toISOString() };
    return v;
  });
}

export function decode<T>(text: string): T {
  return JSON.parse(text, (_key, v: unknown) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      if (typeof o.$n === 'string' && Object.keys(o).length === 1) return BigInt(o.$n);
      if (typeof o.$d === 'string' && Object.keys(o).length === 1) return new Date(o.$d);
    }
    return v;
  }) as T;
}

export class MemoryFakeStore implements FakeStore {
  private readonly records = new Map<string, string>();
  private queue: Promise<unknown> = Promise.resolve();

  async add(kind: FakeKind, id: string, value: object) {
    const key = `${kind}:${id}`;
    if (this.records.has(key)) return false;
    this.records.set(key, encode(value));
    return true;
  }

  async put(kind: FakeKind, id: string, value: object) {
    this.records.set(`${kind}:${id}`, encode(value));
  }

  async get<T>(kind: FakeKind, id: string) {
    const text = this.records.get(`${kind}:${id}`);
    return text === undefined ? null : decode<T>(text);
  }

  async change<T>(kind: FakeKind, id: string, fn: (value: T) => void) {
    const value = await this.get<T>(kind, id);
    if (value === null) return null;
    fn(value);
    this.records.set(`${kind}:${id}`, encode(value));
    return value;
  }

  async list<T>(kind: FakeKind) {
    const prefix = `${kind}:`;
    return [...this.records]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, text]) => ({ id: key.slice(prefix.length), value: decode<T>(text) }));
  }

  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

type Many = { many<R>(text: string, params?: readonly unknown[]): Promise<R[]> };

/** The slice of Database the Postgres store needs: payments may not import db. */
export interface FakeStoreDb {
  sql: Many;
  tx<T>(fn: (sql: Many) => Promise<T>): Promise<T>;
}

/**
 * Lives in its own schema, created on first use rather than by a migration: it
 * is the simulator's state, not the product's, and a live deployment never
 * has it.
 */
export class PgFakeStore implements FakeStore {
  private ready: Promise<void> | null = null;

  constructor(private readonly db: FakeStoreDb) {}

  async add(kind: FakeKind, id: string, value: object) {
    const rows = await this.run((sql) =>
      sql.many(`INSERT INTO fake_paystack.records (kind, id, data) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING 1`, [kind, id, encode(value)]),
    );
    return rows.length === 1;
  }

  async put(kind: FakeKind, id: string, value: object) {
    await this.run((sql) =>
      sql.many(`INSERT INTO fake_paystack.records (kind, id, data) VALUES ($1, $2, $3) ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data`, [kind, id, encode(value)]),
    );
  }

  async get<T>(kind: FakeKind, id: string) {
    const rows = await this.run((sql) => sql.many<{ data: string }>(`SELECT data FROM fake_paystack.records WHERE kind = $1 AND id = $2`, [kind, id]));
    return rows[0] ? decode<T>(rows[0].data) : null;
  }

  async change<T>(kind: FakeKind, id: string, fn: (value: T) => void) {
    await this.setup();
    return this.db.tx(async (sql) => {
      const rows = await sql.many<{ data: string }>(`SELECT data FROM fake_paystack.records WHERE kind = $1 AND id = $2 FOR UPDATE`, [kind, id]);
      if (!rows[0]) return null;
      const value = decode<T>(rows[0].data);
      fn(value);
      await sql.many(`UPDATE fake_paystack.records SET data = $3 WHERE kind = $1 AND id = $2`, [kind, id, encode(value)]);
      return value;
    });
  }

  async list<T>(kind: FakeKind) {
    const rows = await this.run((sql) => sql.many<{ id: string; data: string }>(`SELECT id, data FROM fake_paystack.records WHERE kind = $1 ORDER BY seq`, [kind]));
    return rows.map((r) => ({ id: r.id, value: decode<T>(r.data) }));
  }

  /**
   * A session-level lock would tie up a pooled connection between statements,
   * so this holds a transaction-level advisory lock while `fn` runs. `fn`'s own
   * queries go through other connections; that's fine, because only exclusive
   * sections take the lock.
   */
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    await this.setup();
    return this.db.tx(async (sql) => {
      await sql.many(`SELECT pg_advisory_xact_lock(hashtext('fake_paystack.exclusive'))`);
      return fn();
    });
  }

  /**
   * One statement, outside a transaction: one round trip. The webhook inbox
   * verifies each charge in turn, so a BEGIN … COMMIT here showed up as inbox
   * lag under load.
   */
  private async run<T>(fn: (sql: Many) => Promise<T>): Promise<T> {
    await this.setup();
    return fn(this.db.sql);
  }

  private setup(): Promise<void> {
    this.ready ??= this.db
      .tx(async (sql) => {
        // Two processes starting together would race on CREATE … IF NOT EXISTS.
        await sql.many(`SELECT pg_advisory_xact_lock(hashtext('fake_paystack.setup'))`);
        await sql.many(`CREATE SCHEMA IF NOT EXISTS fake_paystack`);
        await sql.many(
          `CREATE TABLE IF NOT EXISTS fake_paystack.records (
             kind text NOT NULL,
             id text NOT NULL,
             data text NOT NULL,
             seq bigserial NOT NULL,
             created_at timestamptz NOT NULL DEFAULT now(),
             PRIMARY KEY (kind, id))`,
        );
      })
      .catch((err: unknown) => {
        this.ready = null;
        throw err;
      });
    return this.ready;
  }
}
