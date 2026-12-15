import { Inject, Injectable } from '@nestjs/common';
import { AUDIT_CHAIN_BREAKS_SQL } from '../audit/audit.service.js';
import { Database } from '../db/database.js';
import { CLOSED_PERIOD_BREAKS_SQL } from '../ledger/books.service.js';
import { DEPOSIT_WINDOW_DAYS } from './bank-statement.js';

export interface ReconCheck {
  name: string;
  description: string;
  ok: boolean;
  breaks: unknown[];
}

const SIGN = `CASE WHEN a.type IN ('asset', 'expense') THEN 1 ELSE -1 END`;

/** Balance per currency of a lazy system account, as SQL. */
const systemBalance = (code: string) => `
  SELECT a.currency, COALESCE(SUM(p.amount), 0)::bigint * ${SIGN} AS amount
  FROM accounts a LEFT JOIN postings p ON p.account_id = a.id
  WHERE a.tenant_id = $1 AND a.code = '${code}' GROUP BY a.currency, a.type`;

/**
 * Internal reconciliation: the ledger checked against itself and against the
 * operational tables. Every check returns the rows that break it ("breaks");
 * an empty list means the books agree. Run nightly and after incidents.
 *
 * The settlement checks are the ledger's side of the three-way reconciliation
 * with Paystack's settlement reports and the bank statement
 * (marketplace/settlements.service.ts, docs/DESIGN.md §31).
 */
@Injectable()
export class ReconService {
  constructor(@Inject(Database) private readonly db: Database) {}

  async run(tenantId: string): Promise<{ ok: boolean; checkedAt: string; checks: ReconCheck[]; openExceptions: unknown[] }> {
    const q = (sql: string) => this.db.sql.many<Record<string, unknown>>(sql, [tenantId]);
    const checks: ReconCheck[] = [];
    const add = (name: string, description: string, breaks: unknown[]) =>
      checks.push({ name, description, ok: breaks.length === 0, breaks: breaks.map(stringify) });

    add(
      'trial_balance',
      'All postings sum to zero in every currency',
      await q(`SELECT p.currency, SUM(p.amount)::bigint AS off_by FROM postings p JOIN accounts a ON a.id = p.account_id
               WHERE a.tenant_id = $1 GROUP BY p.currency HAVING SUM(p.amount) <> 0`),
    );

    add(
      'balance_cache',
      'Every cached balance and version equals the sum and count of its postings',
      await q(`SELECT ab.account_id, ab.balance, s.computed, ab.version, s.n FROM account_balances ab
               JOIN accounts a ON a.id = ab.account_id
               CROSS JOIN LATERAL (SELECT COALESCE(SUM(amount), 0)::bigint * ${SIGN} AS computed, COUNT(*)::bigint AS n
                                   FROM postings WHERE account_id = ab.account_id) s
               WHERE a.tenant_id = $1 AND (ab.balance <> s.computed OR ab.version <> s.n)`),
    );

    add(
      'version_chain',
      'Every eager account has postings numbered 1..n with running balances that add up',
      await q(`SELECT account_id, account_version, balance_after, expected FROM (
                 SELECT p.account_id, p.account_version, p.balance_after,
                        SUM(p.amount * ${SIGN}) OVER w AS expected, ROW_NUMBER() OVER w AS rn
                 FROM postings p JOIN accounts a ON a.id = p.account_id
                 WHERE a.tenant_id = $1 AND a.balance_mode = 'eager'
                 WINDOW w AS (PARTITION BY p.account_id ORDER BY p.account_version)) x
               WHERE account_version <> rn OR balance_after <> expected`),
    );

    add(
      'escrow',
      'Each paid order holds (amount - refunds - chargebacks) in escrow; each settled order holds nothing',
      await q(`SELECT o.id AS order_id, o.status, ab.balance,
                      CASE WHEN o.status = 'paid' THEN o.amount - o.refunded_amount - o.disputed_amount ELSE 0 END AS expected
               FROM orders o
               JOIN accounts a ON a.tenant_id = o.tenant_id AND a.code = 'escrow:order:' || o.id AND a.currency = o.currency
               JOIN account_balances ab ON ab.account_id = a.id
               WHERE o.tenant_id = $1 AND o.status IN ('paid', 'settled')
                 AND ab.balance <> CASE WHEN o.status = 'paid' THEN o.amount - o.refunded_amount - o.disputed_amount ELSE 0 END`),
    );

    add(
      'vendor_pending',
      'Each vendor:pending balance equals the unreleased remainder of its payout holds',
      await q(`SELECT a.id AS account_id, a.currency, ab.balance, COALESCE(h.expected, 0) AS expected
               FROM accounts a JOIN account_balances ab ON ab.account_id = a.id
               LEFT JOIN LATERAL (SELECT SUM(vendor_amount - vendor_refunded)::bigint AS expected FROM payout_holds
                                  WHERE status = 'pending' AND tenant_id = a.tenant_id AND currency = a.currency
                                    AND 'vendor:' || vendor_id || ':pending' = a.code) h ON true
               WHERE a.tenant_id = $1 AND a.code LIKE 'vendor:%:pending' AND ab.balance <> COALESCE(h.expected, 0)`),
    );

    add(
      'withdrawals_clearing',
      'Withdrawals clearing equals the sum of in-flight withdrawals',
      await this.compare(
        tenantId,
        systemBalance('system:clearing:withdrawals'),
        `SELECT currency, SUM(amount)::bigint AS amount FROM withdrawals
         WHERE tenant_id = $1 AND status IN ('funds_held', 'transfer_pending', 'unknown') GROUP BY currency`,
      ),
    );

    add(
      'refunds_clearing',
      'Refunds clearing equals the sum of in-flight refunds',
      await this.compare(
        tenantId,
        systemBalance('system:clearing:refunds'),
        `SELECT currency, SUM(amount)::bigint AS amount FROM refunds
         WHERE tenant_id = $1 AND status IN ('pending', 'processing', 'needs_review') GROUP BY currency`,
      ),
    );

    add(
      'vat_payable',
      'VAT payable equals the VAT charged on settled sales, less what refunds gave back',
      await this.compare(
        tenantId,
        systemBalance('system:vat_payable'),
        `SELECT currency, SUM(vat_amount - vat_refunded)::bigint AS amount FROM payout_holds
         WHERE tenant_id = $1 GROUP BY currency HAVING SUM(vat_amount - vat_refunded) <> 0`,
      ),
    );

    add(
      'disputes',
      'Each open chargeback holds its amount aside; a decided one holds nothing',
      await q(`SELECT d.id AS dispute_id, d.status, ab.balance, CASE WHEN d.status = 'open' THEN d.amount ELSE 0 END AS expected
               FROM disputes d
               JOIN accounts a ON a.tenant_id = d.tenant_id AND a.code = 'dispute:' || d.id AND a.currency = d.currency
               JOIN account_balances ab ON ab.account_id = a.id
               WHERE d.tenant_id = $1 AND ab.balance <> CASE WHEN d.status = 'open' THEN d.amount ELSE 0 END`),
    );

    add(
      'settlements_in_transit',
      'Money in transit equals the settlements Paystack paid out that no bank deposit matches yet',
      await this.compare(
        tenantId,
        systemBalance('system:settlements_in_transit'),
        `SELECT currency, SUM(amount)::bigint AS amount FROM settlements WHERE tenant_id = $1 AND status = 'in_transit' GROUP BY currency`,
      ),
    );

    add(
      'bank',
      'The bank account in the ledger equals the settlement deposits matched on bank statements',
      await this.compare(
        tenantId,
        systemBalance('system:bank'),
        `SELECT currency, SUM(amount)::bigint AS amount FROM settlements WHERE tenant_id = $1 AND status = 'deposited' GROUP BY currency`,
      ),
    );

    add(
      'settlement_deposits',
      `Every settlement arrived at the bank within ${DEPOSIT_WINDOW_DAYS} days, where a statement covers those days`,
      await q(`SELECT s.id AS settlement_id, s.provider_settlement_id, s.currency, s.amount, s.settled_on::text AS settled_on
               FROM settlements s
               WHERE s.tenant_id = $1 AND s.status = 'in_transit'
                 AND (SELECT max(i.period_to) FROM bank_statement_imports i WHERE i.tenant_id = s.tenant_id AND i.currency = s.currency)
                     >= s.settled_on + ${DEPOSIT_WINDOW_DAYS}
               ORDER BY s.settled_on`),
    );

    add(
      'settlement_lines',
      "Every line of every settlement agrees with the ledger (or a person has resolved it)",
      await q(`SELECT kind, reference, details FROM recon_exceptions
               WHERE tenant_id = $1 AND status = 'open' AND (kind LIKE 'settlement_line_%' OR kind = 'settlement_total_mismatch')
               ORDER BY id`),
    );

    add(
      'charges_settled',
      'Every charge the ledger captured was in a settlement within two days (from the first settled charge on)',
      await q(`WITH first AS (
                 SELECT o.currency, min(o.paid_at) AS paid_at FROM settlement_lines l
                 JOIN orders o ON o.tenant_id = l.tenant_id AND o.paystack_reference = l.reference
                 WHERE l.tenant_id = $1 AND l.kind = 'charge' GROUP BY o.currency)
               SELECT o.id AS order_id, o.paystack_reference, o.currency, o.amount, o.paid_at FROM orders o JOIN first f ON f.currency = o.currency
               WHERE o.tenant_id = $1 AND o.status IN ('paid', 'settled') AND o.paid_at >= f.paid_at
                 AND NOT EXISTS (SELECT 1 FROM settlement_lines l WHERE l.tenant_id = o.tenant_id AND l.kind = 'charge' AND l.reference = o.paystack_reference)
                 AND EXISTS (SELECT 1 FROM settlements s WHERE s.tenant_id = o.tenant_id AND s.currency = o.currency
                             AND s.settled_on >= (o.paid_at AT TIME ZONE 'Africa/Lagos')::date + 2)
               ORDER BY o.paid_at`),
    );

    add('closed_periods', 'Balances snapshotted when the books closed still equal their postings', await q(CLOSED_PERIOD_BREAKS_SQL));

    add('audit_chain', 'Every audit event is intact and links to the one before it', await q(AUDIT_CHAIN_BREAKS_SQL));

    add(
      'webhook_inbox',
      'No provider webhook about this marketplace has been given up on',
      await q(`SELECT id, event_type, subject_kind, subject_ref, attempts, last_error, dead_at FROM webhook_events
               WHERE tenant_id = $1 AND dead_at IS NOT NULL ORDER BY id`),
    );

    const openExceptions = (
      await q(`SELECT id, kind, reference, details, created_at FROM recon_exceptions
               WHERE (tenant_id = $1 OR tenant_id IS NULL) AND status = 'open' ORDER BY id`)
    ).map(stringify);

    return { ok: checks.every((c) => c.ok), checkedAt: new Date().toISOString(), checks, openExceptions };
  }

  /** Full outer diff of two (currency, amount) result sets. */
  private async compare(tenantId: string, actualSql: string, expectedSql: string) {
    const [actual, expected] = await Promise.all([
      this.db.sql.many<{ currency: string; amount: bigint }>(actualSql, [tenantId]),
      this.db.sql.many<{ currency: string; amount: bigint }>(expectedSql, [tenantId]),
    ]);
    const currencies = new Set([...actual, ...expected].map((r) => r.currency));
    const breaks = [];
    for (const currency of currencies) {
      const a = actual.find((r) => r.currency === currency)?.amount ?? 0n;
      const e = expected.find((r) => r.currency === currency)?.amount ?? 0n;
      if (a !== e) breaks.push({ currency, ledger: a, expected: e });
    }
    return breaks;
  }
}

function stringify(row: unknown): unknown {
  return JSON.parse(JSON.stringify(row, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
}
