import { Inject, Injectable } from '@nestjs/common';
import { AppError, Errors } from '../common/errors.js';
import { Database, type Sql } from '../db/database.js';

/** Signed so that each account's balance grows in its normal direction, like account_balances. */
const NORMAL = `CASE WHEN a.type IN ('asset', 'expense') THEN 1 ELSE -1 END`;

/** The last UTC day of the month containing `day`. */
export function monthEnd(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
}

export interface BooksState {
  closedThrough: string | null;
  /** The most recent month end that has fully passed, i.e. the latest date that could be closed now. */
  closableThrough: string;
}

/**
 * Closing the books (migrations/008): a tenant closes through a month end, after
 * which no journal may be dated on or before it, and every account's balance at
 * that date is snapshotted. Corrections go into the open period.
 */
@Injectable()
export class BooksService {
  constructor(@Inject(Database) private readonly db: Database) {}

  async state(tenantId: string): Promise<BooksState> {
    const t = await this.db.tenant(tenantId).one<{ books_closed_through: string | null; last_month_end: string }>(
      `SELECT books_closed_through::text, (date_trunc('month', now() AT TIME ZONE 'UTC') - interval '1 day')::date::text AS last_month_end
       FROM tenants WHERE id = $1`,
      [tenantId],
    );
    return { closedThrough: t.books_closed_through, closableThrough: t.last_month_end };
  }

  /**
   * Closes the books through `through` (a month end that has passed), snapshotting
   * every account. Runs in the caller's tenant-scoped transaction; `audit` is
   * called inside it, so the close and its audit event commit together.
   */
  async close(sql: Sql, tenantId: string, through: string): Promise<{ closedThrough: string; accounts: number }> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(through) || Number.isNaN(Date.parse(`${through}T00:00:00Z`))) {
      throw Errors.validation('through must be a date, YYYY-MM-DD');
    }
    if (monthEnd(through) !== through) throw Errors.validation('Books close at a month end');
    // Exclusive: waits for journals being written right now, and holds new ones off
    // until the snapshot is taken (they take the shared lock; see migrations/008).
    await sql.exec(`SELECT pg_advisory_xact_lock(hashtextextended('books:' || $1::text, 0))`, [tenantId]);
    const t = await sql.one<{ books_closed_through: string | null; sandbox_signups: boolean; last_month_end: string }>(
      `SELECT books_closed_through::text, sandbox_signups,
              (date_trunc('month', now() AT TIME ZONE 'UTC') - interval '1 day')::date::text AS last_month_end
       FROM tenants WHERE id = $1 FOR UPDATE`,
      [tenantId],
    );
    if (t.sandbox_signups) {
      // Sandbox stores are created with months of back-dated history.
      throw new AppError(409, 'books_close_disabled', 'This tenant creates demo sandbox stores with back-dated history, so its books stay open');
    }
    if (through > t.last_month_end) throw Errors.invalidState('period_not_over', `The month ending ${through} isn't over yet`);
    if (t.books_closed_through && through <= t.books_closed_through) {
      throw Errors.invalidState('period_closed', `The books are already closed through ${t.books_closed_through}`);
    }
    const snapped = await sql.exec(
      `INSERT INTO balance_snapshots (tenant_id, account_id, as_of, currency, balance, postings)
       SELECT a.tenant_id, a.id, $2::date, a.currency,
              COALESCE(SUM(p.amount) FILTER (WHERE j.id IS NOT NULL), 0) * ${NORMAL},
              COUNT(j.id)
       FROM accounts a
       LEFT JOIN postings p ON p.account_id = a.id
       LEFT JOIN journal_entries j ON j.id = p.journal_id AND (j.effective_at AT TIME ZONE 'UTC')::date <= $2::date
       WHERE a.tenant_id = $1
       GROUP BY a.id`,
      [tenantId, through],
    );
    await sql.exec(`UPDATE tenants SET books_closed_through = $2 WHERE id = $1`, [tenantId, through]);
    return { closedThrough: through, accounts: snapped };
  }

  /** An account's balance at the end of a UTC day: the latest snapshot at or before it, plus postings since. */
  async balanceAsOf(sql: Sql, accountId: string, asOf: string): Promise<{ balance: bigint; fromSnapshot: string | null }> {
    const row = await sql.one<{ balance: bigint; snapshot: string | null }>(
      `WITH snap AS (
         SELECT as_of, balance FROM balance_snapshots WHERE account_id = $1 AND as_of <= $2::date ORDER BY as_of DESC LIMIT 1
       )
       SELECT (COALESCE((SELECT balance FROM snap), 0) + COALESCE((
                SELECT SUM(p.amount) * ${NORMAL} FROM postings p
                JOIN journal_entries j ON j.id = p.journal_id
                JOIN accounts a ON a.id = p.account_id
                WHERE p.account_id = $1
                  AND (j.effective_at AT TIME ZONE 'UTC')::date <= $2::date
                  AND (j.effective_at AT TIME ZONE 'UTC')::date > COALESCE((SELECT as_of FROM snap), '-infinity'::date)
                GROUP BY a.type), 0))::bigint AS balance,
              (SELECT as_of::text FROM snap) AS snapshot`,
      [accountId, asOf],
    );
    return { balance: row.balance, fromSnapshot: row.snapshot };
  }
}

/** Snapshots that no longer match their postings: the closed books changed. Empty when intact. */
export const CLOSED_PERIOD_BREAKS_SQL = `
  SELECT s.account_id, s.as_of::text, s.balance AS snapshot, c.balance AS now, s.postings AS snapshot_postings, c.n AS postings_now
  FROM balance_snapshots s
  JOIN accounts a ON a.id = s.account_id
  CROSS JOIN LATERAL (
    SELECT (COALESCE(SUM(p.amount), 0) * ${NORMAL})::bigint AS balance, COUNT(*) AS n
    FROM postings p JOIN journal_entries j ON j.id = p.journal_id
    WHERE p.account_id = s.account_id AND (j.effective_at AT TIME ZONE 'UTC')::date <= s.as_of
  ) c
  WHERE s.tenant_id = $1 AND (s.balance <> c.balance OR s.postings <> c.n)`;
