import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { Errors } from '../common/errors.js';
import { sha256 } from '../common/hash.js';
import type { Tenant } from '../common/http.js';
import type { Currency } from '../common/money.js';
import { Database, type Sql } from '../db/database.js';
import { AccountsService, SystemAccounts } from '../ledger/accounts.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { PAYMENT_PROVIDER, type PaymentProvider, type ProviderSettlement, type SettlementLine } from '../payments/provider.js';
import { DEPOSIT_WINDOW_DAYS, parseBankStatement } from '../recon/bank-statement.js';
import { recordReconException } from '../recon/exceptions.js';

/** How far back each sync asks the provider. */
const SYNC_LOOKBACK_DAYS = 14;

export type LineResult = 'matched' | 'unknown' | 'mismatch' | 'duplicate';

export interface SettlementRow {
  id: string;
  tenant_id: string;
  provider: string;
  provider_settlement_id: string;
  currency: string;
  settled_on: string;
  amount: bigint;
  gross: bigint;
  fees: bigint;
  deductions: bigint;
  status: 'in_transit' | 'deposited';
  breaks: number;
  journal_id: string;
  bank_line_id: string | null;
  deposit_journal_id: string | null;
  created_at: Date;
  deposited_at: Date | null;
}

export interface SettlementLineRow {
  id: bigint;
  kind: SettlementLine['kind'];
  reference: string;
  amount: bigint;
  fees: bigint;
  result: LineResult;
  details: Record<string, unknown>;
}

export interface BankLineRow {
  id: string;
  currency: string;
  posted_on: string;
  narration: string;
  amount: bigint;
  balance: bigint | null;
  settlement_id: string | null;
}

// Dates as text: pg would otherwise turn a DATE into local midnight.
const SETTLEMENT = `s.id, s.tenant_id, s.provider, s.provider_settlement_id, s.currency, s.settled_on::text AS settled_on, s.amount, s.gross,
  s.fees, s.deductions, s.status, s.breaks, s.journal_id, s.bank_line_id, s.deposit_journal_id, s.created_at, s.deposited_at`;
const BANK_LINE = `b.id, b.currency, b.posted_on::text AS posted_on, b.narration, b.amount, b.balance, b.settlement_id`;

/** For jsonb: bigints as strings. */
const jsonSafe = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x));

const lagosToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/**
 * Three-way settlement reconciliation (docs/DESIGN.md §31): the same money in
 * our ledger, in Paystack's settlement reports and on the bank statement.
 *
 *   ledger ◀──lines──▶ Paystack settlement ◀──amount and date──▶ bank deposit
 *
 * sync() records each settlement Paystack has paid out, checks every line of
 * it against the ledger (a charge we captured for that amount and fee, a
 * refund or chargeback we paid), and moves its amount from
 * system:paystack_balance to system:settlements_in_transit. importStatement()
 * reads the bank's CSV and matches each settlement to the deposit that paid
 * it, which moves the amount on to system:bank. Whatever disagrees becomes a
 * reconciliation exception for a person.
 */
@Injectable()
export class SettlementsService {
  private readonly logger = new Logger(SettlementsService.name);

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(LedgerService) private readonly ledger: LedgerService,
    @Inject(AccountsService) private readonly accounts: AccountsService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /** Records settlements paid out between these days (default: the last two weeks). Safe to repeat. */
  async sync(opts: { from?: string; to?: string } = {}): Promise<{ fetched: number; recorded: number }> {
    const to = opts.to ?? lagosToday();
    const from = opts.from ?? addDays(to, -SYNC_LOOKBACK_DAYS);
    const settlements = await this.provider.listSettlements({ from, to });
    let recorded = 0;
    let firstError: unknown;
    for (const s of settlements) {
      if (s.state !== 'paid') continue;
      try {
        if (await this.record(s)) recorded++;
      } catch (err) {
        // One bad settlement mustn't hold up the rest; the job reports it.
        this.logger.warn(`settlement ${s.settlementId}: ${(err as Error).message}`);
        firstError ??= err;
      }
    }
    if (firstError) throw firstError;
    if (recorded) this.logger.log(`recorded ${recorded} settlement(s)`);
    return { fetched: settlements.length, recorded };
  }

  private async record(s: ProviderSettlement): Promise<boolean> {
    const known = await this.db.sql.maybeOne(`SELECT 1 FROM settlements WHERE provider = $1 AND provider_settlement_id = $2`, [
      this.provider.name,
      s.settlementId,
    ]);
    if (known) return false;
    // Whose money it is, from what its lines are about.
    const owners = await this.ownersOf(s.lines);
    const tenants = [...new Set([...owners.values()])];
    const tenantId = tenants[0];
    if (tenants.length !== 1 || !tenantId) {
      await recordReconException(this.db.sql, {
        tenantId: null,
        kind: 'settlement_unattributed',
        reference: `${this.provider.name}:${s.settlementId}`,
        details: { currency: s.currency, amount: s.amount, settledOn: s.settledOn, marketplaces: tenants.length },
      });
      return false;
    }
    return this.db.tx(async (sql) => {
      const id = randomUUID();
      const paystack = await this.accounts.ensure(sql, tenantId, SystemAccounts.paystackBalance, s.currency);
      const inTransit = await this.accounts.ensure(sql, tenantId, SystemAccounts.settlementsInTransit, s.currency);
      // What the provider paid out is a fact, whatever we think of its lines.
      const { journal, replayed } = await this.ledger.post(sql, {
        tenantId,
        idempotencyKey: `settlement:${this.provider.name}:${s.settlementId}`,
        kind: 'settlement_paid',
        metadata: { settlementId: id, providerSettlementId: s.settlementId, settledOn: s.settledOn },
        lines: [
          { accountId: inTransit.id, amount: s.amount },
          { accountId: paystack.id, amount: -s.amount },
        ],
      });
      if (replayed) return false;
      const charges = s.lines.filter((l) => l.kind === 'charge');
      const gross = charges.reduce((sum, l) => sum + l.amount, 0n);
      const fees = charges.reduce((sum, l) => sum + l.fees, 0n);
      const deductions = s.lines.filter((l) => l.kind !== 'charge').reduce((sum, l) => sum + l.amount, 0n);
      await sql.exec(
        `INSERT INTO settlements (id, tenant_id, provider, provider_settlement_id, currency, settled_on, amount, gross, fees, deductions, status, journal_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'in_transit', $11)`,
        [id, tenantId, this.provider.name, s.settlementId, s.currency, s.settledOn, s.amount.toString(), gross.toString(), fees.toString(), deductions.toString(), journal.id],
      );

      let breaks = 0;
      const seen = new Set<string>();
      for (const line of s.lines) {
        const key = `${line.kind}:${line.reference}`;
        const { result, details } = seen.has(key)
          ? { result: 'duplicate' as const, details: { reason: 'twice in this settlement' } }
          : await this.check(sql, tenantId, s.currency, id, line);
        seen.add(key);
        await sql.exec(
          `INSERT INTO settlement_lines (tenant_id, settlement_id, kind, reference, amount, fees, result, details) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [tenantId, id, line.kind, line.reference, line.amount.toString(), line.fees.toString(), result, jsonSafe(details)],
        );
        if (result !== 'matched') {
          breaks++;
          await recordReconException(sql, {
            tenantId,
            kind: `settlement_line_${result}`,
            reference: `${s.settlementId}:${key}`,
            details: { settlementId: id, kind: line.kind, reference: line.reference, amount: line.amount, fees: line.fees, ...details },
          });
        }
      }
      const lineTotal = gross - fees - deductions;
      if (lineTotal !== s.amount) {
        breaks++;
        await recordReconException(sql, {
          tenantId,
          kind: 'settlement_total_mismatch',
          reference: s.settlementId,
          details: { settlementId: id, paid: s.amount, lines: lineTotal },
        });
      }
      if (breaks) await sql.exec(`UPDATE settlements SET breaks = $2 WHERE id = $1`, [id, breaks]);
      // The statement may have been imported before the settlement was synced.
      await this.matchDeposits(sql, tenantId, s.currency);
      return true;
    }, { tenantId });
  }

  /** Each line's marketplace, by what it refers to. Lines nobody recognises are left out. */
  private async ownersOf(lines: SettlementLine[]): Promise<Map<number, string>> {
    const refs = (kind: SettlementLine['kind']) => lines.filter((l) => l.kind === kind).map((l) => l.reference);
    const found = await this.db.sql.many<{ kind: string; ref: string; tenant_id: string }>(
      `SELECT 'charge' AS kind, paystack_reference AS ref, tenant_id FROM orders WHERE paystack_reference = ANY($1::text[])
       UNION ALL SELECT 'refund', provider_refund_id, tenant_id FROM refunds WHERE provider_refund_id = ANY($2::text[])
       UNION ALL SELECT 'chargeback', provider_dispute_id, tenant_id FROM disputes WHERE provider_dispute_id = ANY($3::text[])`,
      [refs('charge'), refs('refund'), refs('chargeback')],
    );
    const byKey = new Map(found.map((r) => [`${r.kind}:${r.ref}`, r.tenant_id]));
    const owners = new Map<number, string>();
    lines.forEach((l, i) => {
      const t = byKey.get(`${l.kind}:${l.reference}`);
      if (t) owners.set(i, t);
    });
    return owners;
  }

  /** What our ledger says about one line of a settlement. */
  private async check(
    sql: Sql,
    tenantId: string,
    currency: string,
    settlementId: string,
    line: SettlementLine,
  ): Promise<{ result: LineResult; details: Record<string, unknown> }> {
    const earlier = await sql.maybeOne<{ provider_settlement_id: string }>(
      `SELECT s.provider_settlement_id FROM settlement_lines l JOIN settlements s ON s.id = l.settlement_id
       WHERE l.tenant_id = $1 AND l.kind = $2 AND l.reference = $3 AND l.settlement_id <> $4 LIMIT 1`,
      [tenantId, line.kind, line.reference, settlementId],
    );
    if (earlier) return { result: 'duplicate', details: { reason: `already in settlement ${earlier.provider_settlement_id}` } };
    const mismatch = (ledger: Record<string, unknown>) => ({ result: 'mismatch' as const, details: { ledger } });

    if (line.kind === 'charge') {
      const o = await sql.maybeOne<{ id: string; status: string; amount: bigint; currency: string; paystack_fee: bigint | null }>(
        `SELECT id, status, amount, currency, paystack_fee FROM orders WHERE tenant_id = $1 AND paystack_reference = $2`,
        [tenantId, line.reference],
      );
      if (!o) return { result: 'unknown', details: { reason: 'no order has this charge reference' } };
      if (o.status === 'awaiting_payment') return { result: 'unknown', details: { orderId: o.id, reason: 'the ledger never captured this charge' } };
      if (o.amount !== line.amount || o.currency !== currency || (o.paystack_fee ?? 0n) !== line.fees) {
        return mismatch({ orderId: o.id, amount: o.amount, currency: o.currency, fees: o.paystack_fee ?? 0n });
      }
      return { result: 'matched', details: { orderId: o.id } };
    }
    if (line.kind === 'refund') {
      const r = await sql.maybeOne<{ id: string; status: string; amount: bigint; currency: string }>(
        `SELECT id, status, amount, currency FROM refunds WHERE tenant_id = $1 AND provider_refund_id = $2`,
        [tenantId, line.reference],
      );
      if (!r) return { result: 'unknown', details: { reason: 'no refund has this provider id' } };
      if (r.status !== 'processed' || r.amount !== line.amount || r.currency !== currency) {
        return mismatch({ refundId: r.id, status: r.status, amount: r.amount, currency: r.currency });
      }
      return { result: 'matched', details: { refundId: r.id } };
    }
    const d = await sql.maybeOne<{ id: string; status: string; amount: bigint; currency: string }>(
      `SELECT id, status, amount, currency FROM disputes WHERE tenant_id = $1 AND provider_dispute_id = $2`,
      [tenantId, line.reference],
    );
    if (!d) return { result: 'unknown', details: { reason: 'no dispute has this provider id' } };
    if (d.status !== 'lost' || d.amount !== line.amount || d.currency !== currency) {
      return mismatch({ disputeId: d.id, status: d.status, amount: d.amount, currency: d.currency });
    }
    return { result: 'matched', details: { disputeId: d.id } };
  }

  /**
   * Pairs each settlement still in transit with an unclaimed bank credit of the
   * same amount, dated on the settlement day or up to DEPOSIT_WINDOW_DAYS after,
   * preferring one whose narration names the settlement. Each pair moves the
   * money from in transit to the bank.
   */
  private async matchDeposits(sql: Sql, tenantId: string, currency: string): Promise<number> {
    const open = await sql.many<SettlementRow>(
      `SELECT ${SETTLEMENT} FROM settlements s WHERE s.tenant_id = $1 AND s.currency = $2 AND s.status = 'in_transit'
       ORDER BY s.settled_on, s.created_at FOR UPDATE`,
      [tenantId, currency],
    );
    let matched = 0;
    for (const s of open) {
      const line = await sql.maybeOne<BankLineRow>(
        `SELECT ${BANK_LINE} FROM bank_statement_lines b
         WHERE b.tenant_id = $1 AND b.currency = $2 AND b.settlement_id IS NULL AND b.amount = $3
           AND b.posted_on BETWEEN $4::date AND $4::date + $5::int
         ORDER BY (strpos(b.narration, $6) > 0) DESC, b.posted_on, b.created_at LIMIT 1 FOR UPDATE`,
        [tenantId, currency, s.amount.toString(), s.settled_on, DEPOSIT_WINDOW_DAYS, s.provider_settlement_id],
      );
      if (!line) continue;
      const inTransit = await this.accounts.ensure(sql, tenantId, SystemAccounts.settlementsInTransit, currency);
      const bank = await this.accounts.ensure(sql, tenantId, SystemAccounts.bank, currency);
      const { journal } = await this.ledger.post(sql, {
        tenantId,
        idempotencyKey: `deposit:${s.id}`,
        kind: 'settlement_deposited',
        metadata: { settlementId: s.id, bankLineId: line.id, postedOn: line.posted_on },
        lines: [
          { accountId: bank.id, amount: s.amount },
          { accountId: inTransit.id, amount: -s.amount },
        ],
      });
      await sql.exec(`UPDATE bank_statement_lines SET settlement_id = $2 WHERE id = $1`, [line.id, s.id]);
      await sql.exec(
        `UPDATE settlements SET status = 'deposited', bank_line_id = $2, deposit_journal_id = $3, deposited_at = now() WHERE id = $1`,
        [s.id, line.id, journal.id],
      );
      matched++;
    }
    return matched;
  }

  /**
   * Reads a bank statement (CSV) and matches its credits to settlements. Lines
   * already imported from an overlapping statement are recognised and skipped.
   */
  async importStatement(
    tenant: Tenant,
    userId: string | null,
    input: { csv: string; currency: Currency; fileName?: string },
  ): Promise<{ importId: string; periodFrom: string; periodTo: string; lines: number; newLines: number; credits: number; matched: number }> {
    const { lines, periodFrom, periodTo } = parseBankStatement(input.csv, input.currency);
    // Identical lines in one file (two equal transfers on a day) are told apart by their order.
    const seen = new Map<string, number>();
    const fingerprints = lines.map((l) => {
      const base = `${input.currency}|${l.postedOn}|${l.amount}|${l.balance ?? ''}|${l.narration}`;
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      return sha256(`${base}|${n}`).toString('hex');
    });
    return this.db.tx(async (sql) => {
      const importId = randomUUID();
      const actor = userId ? `user:${userId}` : 'service';
      await sql.exec(
        `INSERT INTO bank_statement_imports (id, tenant_id, currency, file_name, period_from, period_to, lines, new_lines, imported_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8)`,
        [importId, tenant.id, input.currency, input.fileName?.slice(0, 200) ?? null, periodFrom, periodTo, lines.length, actor],
      );
      const newLines = await sql.exec(
        `INSERT INTO bank_statement_lines (id, tenant_id, import_id, currency, posted_on, narration, amount, balance, fingerprint)
         SELECT gen_random_uuid(), $1, $2, $3, x.d, x.n, x.a, x.b, x.f
         FROM unnest($4::date[], $5::text[], $6::bigint[], $7::bigint[], $8::text[]) AS x(d, n, a, b, f)
         ON CONFLICT (tenant_id, fingerprint) DO NOTHING`,
        [
          tenant.id,
          importId,
          input.currency,
          lines.map((l) => l.postedOn),
          lines.map((l) => l.narration),
          lines.map((l) => l.amount.toString()),
          lines.map((l) => l.balance?.toString() ?? null),
          fingerprints,
        ],
      );
      await sql.exec(`UPDATE bank_statement_imports SET new_lines = $2 WHERE id = $1`, [importId, newLines]);
      const matched = await this.matchDeposits(sql, tenant.id, input.currency);
      await this.audit.record(sql, {
        tenantId: tenant.id,
        actor,
        action: 'bank_statement.imported',
        target: { type: 'bank_statement_import', id: importId },
        details: { currency: input.currency, periodFrom, periodTo, lines: lines.length, newLines, matched },
      });
      return { importId, periodFrom, periodTo, lines: lines.length, newLines, credits: lines.filter((l) => l.amount > 0n).length, matched };
    }, { tenantId: tenant.id });
  }

  // ---- Reading -----------------------------------------------------------------------

  /** Settlements, newest first, each with where it stands on all three sides. */
  async list(tenantId: string, opts: { from?: string; to?: string; limit?: number } = {}) {
    const scoped = this.db.tenant(tenantId);
    const rows = await scoped.many<SettlementRow & { deposit_on: string | null; deposit_narration: string | null; covered_to: string | null }>(
      `SELECT ${SETTLEMENT}, b.posted_on::text AS deposit_on, b.narration AS deposit_narration,
              (SELECT max(i.period_to)::text FROM bank_statement_imports i WHERE i.tenant_id = s.tenant_id AND i.currency = s.currency) AS covered_to
       FROM settlements s LEFT JOIN bank_statement_lines b ON b.id = s.bank_line_id
       WHERE s.tenant_id = $1 AND ($2::date IS NULL OR s.settled_on >= $2) AND ($3::date IS NULL OR s.settled_on <= $3)
       ORDER BY s.settled_on DESC, s.created_at DESC LIMIT $4`,
      [tenantId, opts.from ?? null, opts.to ?? null, Math.min(Math.max(opts.limit ?? 50, 1), 200)],
    );
    const inTransit = await scoped.many<{ currency: string; amount: bigint; count: number }>(
      `SELECT currency, SUM(amount)::bigint AS amount, count(*)::int AS count FROM settlements
       WHERE tenant_id = $1 AND status = 'in_transit' GROUP BY currency ORDER BY currency`,
      [tenantId],
    );
    // Money in that no settlement explains: maybe a settlement we haven't synced, maybe not Paystack's.
    const unmatched = await scoped.many<BankLineRow>(
      `SELECT ${BANK_LINE} FROM bank_statement_lines b WHERE b.tenant_id = $1 AND b.settlement_id IS NULL AND b.amount > 0
       ORDER BY b.posted_on DESC, b.created_at DESC LIMIT 50`,
      [tenantId],
    );
    return {
      data: rows.map((r) => ({
        ...settlementView(r),
        bank: r.deposit_on
          ? { state: 'deposited' as const, postedOn: r.deposit_on, narration: r.deposit_narration }
          : { state: r.covered_to && r.covered_to >= addDays(r.settled_on, DEPOSIT_WINDOW_DAYS) ? ('missing' as const) : ('awaiting_statement' as const), postedOn: null, narration: null },
      })),
      inTransit: inTransit.map((r) => ({ currency: r.currency, amount: r.amount.toString(), settlements: r.count })),
      unmatchedCredits: unmatched.map(bankLineView),
    };
  }

  async get(tenantId: string, settlementId: string) {
    const scoped = this.db.tenant(tenantId);
    const s = await scoped.maybeOne<SettlementRow>(`SELECT ${SETTLEMENT} FROM settlements s WHERE s.id = $1 AND s.tenant_id = $2`, [settlementId, tenantId]);
    if (!s) throw Errors.notFound('Settlement');
    const lines = await scoped.many<SettlementLineRow>(
      `SELECT id, kind, reference, amount, fees, result, details FROM settlement_lines WHERE settlement_id = $1 ORDER BY (result = 'matched'), id`,
      [s.id],
    );
    const deposit = s.bank_line_id
      ? await scoped.one<BankLineRow>(`SELECT ${BANK_LINE} FROM bank_statement_lines b WHERE b.id = $1`, [s.bank_line_id])
      : null;
    return {
      ...settlementView(s),
      deposit: deposit ? bankLineView(deposit) : null,
      lines: lines.map((l) => ({
        kind: l.kind,
        reference: l.reference,
        amount: l.amount.toString(),
        fees: l.fees.toString(),
        result: l.result,
        details: l.details,
      })),
    };
  }
}

export function settlementView(s: SettlementRow) {
  return {
    id: s.id,
    provider: s.provider,
    providerSettlementId: s.provider_settlement_id,
    currency: s.currency,
    settledOn: s.settled_on,
    amount: s.amount.toString(),
    gross: s.gross.toString(),
    fees: s.fees.toString(),
    deductions: s.deductions.toString(),
    status: s.status,
    /** The ledger's side: lines it disagrees with (and the total, if it doesn't add up). */
    breaks: s.breaks,
    depositedAt: s.deposited_at?.toISOString() ?? null,
  };
}

export const bankLineView = (b: BankLineRow) => ({
  id: b.id,
  currency: b.currency,
  postedOn: b.posted_on,
  narration: b.narration,
  amount: b.amount.toString(),
  balance: b.balance?.toString() ?? null,
  settlementId: b.settlement_id,
});
