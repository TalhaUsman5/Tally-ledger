import { Inject, Injectable } from '@nestjs/common';
import { AppError, Errors } from '../common/errors.js';
import { type Currency, exponentOf } from '../common/money.js';
import { Database } from '../db/database.js';
import { vendorAvailableAccount, vendorPendingAccount } from '../ledger/accounts.service.js';

/** Statements are in Lagos time: a vendor's "November" is November where they are. */
export const STATEMENT_TIME_ZONE = 'Africa/Lagos';
/** Past this, ask for a shorter range rather than build a huge file in memory. */
export const MAX_STATEMENT_LINES = 10_000;
export const MAX_EXPORT_DAYS = 366;

const DESCRIPTIONS: Record<string, string> = {
  order_settled: 'Sale',
  refund_initiated: 'Refund to buyer',
  refund_failed: 'Refund reversed',
  payout_released: 'Released from refund window',
  withdrawal_initiated: 'Withdrawal to bank',
  withdrawal_failed: 'Withdrawal returned',
  withdrawal_reversed: 'Bank returned funds',
  fx_conversion: 'Currency conversion',
  vendor_adjustment: 'Adjustment by the marketplace',
};

export interface StatementLine {
  journalId: string;
  at: string;
  kind: string;
  description: string;
  reference: string | null;
  /** For a sale: what the buyer paid, the commission and the VAT on it. */
  gross: string | null;
  commission: string | null;
  vat: string | null;
  /** Signed change to the vendor's total (available + pending). */
  amount: string;
  /** Total after this line. */
  balance: string;
}

interface Bucket {
  available: bigint;
  pending: bigint;
}

/**
 * Account statements: every ledger movement on a vendor's wallets in a period,
 * with opening and closing balances that come from the same postings, so a
 * statement always adds up (opening + lines = closing) and matches the books.
 */
@Injectable()
export class StatementsService {
  constructor(@Inject(Database) private readonly db: Database) {}

  /** One calendar month, Lagos time. `month` is YYYY-MM. */
  async month(tenantId: string, vendorId: string, currency: Currency, month: string) {
    const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
    if (!m) throw Errors.validation('month must be YYYY-MM');
    const from = `${month}-01`;
    const next = Number(m[2]) === 12 ? `${Number(m[1]) + 1}-01-01` : `${m[1]}-${String(Number(m[2]) + 1).padStart(2, '0')}-01`;
    if (from > todayInLagos()) throw Errors.validation('That month hasn’t started yet');
    return { month, ...(await this.build(tenantId, vendorId, currency, from, next)) };
  }

  /** Days `from`..`to` inclusive (YYYY-MM-DD, Lagos time). */
  async range(tenantId: string, vendorId: string, currency: Currency, from: string, to: string) {
    const day = /^\d{4}-\d{2}-\d{2}$/;
    if (!day.test(from) || !day.test(to) || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) {
      throw Errors.validation('from and to must be dates (YYYY-MM-DD)');
    }
    if (to < from) throw Errors.validation('to is before from');
    const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
    if (days > MAX_EXPORT_DAYS) throw Errors.validation(`At most ${MAX_EXPORT_DAYS} days at a time`);
    const end = new Date(Date.parse(to) + 86_400_000).toISOString().slice(0, 10);
    return { from, to, ...(await this.build(tenantId, vendorId, currency, from, end)) };
  }

  private async build(tenantId: string, vendorId: string, currency: Currency, from: string, endExclusive: string) {
    const sql = this.db.tenant(tenantId);
    const vendor = await sql.maybeOne<{ name: string; marketplace: string }>(
      `SELECT v.name, t.name AS marketplace FROM vendors v JOIN tenants t ON t.id = v.tenant_id WHERE v.id = $1 AND v.tenant_id = $2`,
      [vendorId, tenantId],
    );
    if (!vendor) throw Errors.notFound('Vendor');
    const available = vendorAvailableAccount(vendorId).code;
    const pending = vendorPendingAccount(vendorId).code;
    const bounds = `($5::date)::timestamp AT TIME ZONE '${STATEMENT_TIME_ZONE}'`;
    const endBound = `($6::date)::timestamp AT TIME ZONE '${STATEMENT_TIME_ZONE}'`;
    const params = [tenantId, available, pending, currency, from, endExclusive];

    const opening = await sql.one<{ available: bigint; pending: bigint }>(
      `SELECT COALESCE(SUM(-p.amount) FILTER (WHERE a.code = $2), 0)::bigint AS available,
              COALESCE(SUM(-p.amount) FILTER (WHERE a.code = $3), 0)::bigint AS pending
       FROM postings p JOIN accounts a ON a.id = p.account_id JOIN journal_entries j ON j.id = p.journal_id
       WHERE a.tenant_id = $1 AND a.code IN ($2, $3) AND a.currency = $4 AND j.effective_at < ${bounds}`,
      params.slice(0, 5),
    );
    const rows = await sql.many<{
      journal_id: string;
      kind: string;
      effective_at: Date;
      metadata: Record<string, unknown>;
      available_delta: bigint;
      pending_delta: bigint;
      settled_amount: bigint | null;
      commission_amount: bigint | null;
      vat_amount: bigint | null;
    }>(
      `SELECT j.id AS journal_id, j.kind, j.effective_at, j.metadata,
              SUM(-p.amount) FILTER (WHERE a.code = $2)::bigint AS available_delta,
              SUM(-p.amount) FILTER (WHERE a.code = $3)::bigint AS pending_delta,
              h.settled_amount, h.commission_amount, h.vat_amount
       FROM postings p
       JOIN accounts a ON a.id = p.account_id
       JOIN journal_entries j ON j.id = p.journal_id
       LEFT JOIN payout_holds h ON j.kind = 'order_settled' AND h.tenant_id = a.tenant_id AND h.order_id::text = j.metadata->>'orderId'
       WHERE a.tenant_id = $1 AND a.code IN ($2, $3) AND a.currency = $4
         AND j.effective_at >= ${bounds} AND j.effective_at < ${endBound}
       GROUP BY j.id, j.kind, j.effective_at, j.metadata, h.settled_amount, h.commission_amount, h.vat_amount
       ORDER BY j.effective_at, j.id
       LIMIT ${MAX_STATEMENT_LINES + 1}`,
      params,
    );
    if (rows.length > MAX_STATEMENT_LINES) {
      throw new AppError(422, 'statement_too_large', `More than ${MAX_STATEMENT_LINES} lines: choose a shorter period`);
    }

    const open: Bucket = { available: opening.available, pending: opening.pending };
    const close: Bucket = { ...open };
    const totals = { sales: 0n, gross: 0n, commission: 0n, vat: 0n, refunds: 0n, withdrawals: 0n, other: 0n };
    const lines: StatementLine[] = rows.map((r) => {
      const a = r.available_delta ?? 0n;
      const p = r.pending_delta ?? 0n;
      close.available += a;
      close.pending += p;
      const amount = a + p;
      if (r.kind === 'order_settled') {
        totals.sales += amount;
        totals.gross += r.settled_amount ?? 0n;
        totals.commission += r.commission_amount ?? 0n;
        totals.vat += r.vat_amount ?? 0n;
      } else if (r.kind.startsWith('refund_')) totals.refunds += amount;
      else if (r.kind.startsWith('withdrawal_')) totals.withdrawals += amount;
      else totals.other += amount;
      const md = r.metadata;
      const reference = (md.orderId ?? md.withdrawalId ?? md.refundId ?? md.quoteId ?? null) as string | null;
      return {
        journalId: r.journal_id,
        at: r.effective_at.toISOString(),
        kind: r.kind,
        description: DESCRIPTIONS[r.kind] ?? r.kind.replace(/_/g, ' '),
        reference,
        gross: r.settled_amount?.toString() ?? null,
        commission: r.commission_amount?.toString() ?? null,
        vat: r.vat_amount?.toString() ?? null,
        amount: amount.toString(),
        balance: (close.available + close.pending).toString(),
      };
    });

    const view = (b: Bucket) => ({ available: b.available.toString(), pending: b.pending.toString(), total: (b.available + b.pending).toString() });
    return {
      vendor: { id: vendorId, name: vendor.name },
      marketplace: vendor.marketplace,
      currency,
      timeZone: STATEMENT_TIME_ZONE,
      opening: view(open),
      closing: view(close),
      totals: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, v.toString()])) as Record<keyof typeof totals, string>,
      lines,
      generatedAt: new Date().toISOString(),
    };
  }
}

/** The statement as a CSV file: amounts in major units, so a spreadsheet adds them up. */
export function statementCsv(s: { currency: Currency; opening: { total: string }; closing: { total: string }; lines: StatementLine[] }): string {
  const major = (minor: string | null) => (minor === null ? '' : toMajor(BigInt(minor), exponentOf(s.currency)));
  const rows = [
    ['Date (Lagos)', 'Type', 'Description', 'Reference', 'Currency', 'Sale amount', 'Commission', 'VAT', 'Amount', 'Balance'],
    ['', 'opening_balance', 'Opening balance', '', s.currency, '', '', '', '', major(s.opening.total)],
    ...s.lines.map((l) => [
      lagosDateTime(l.at),
      l.kind,
      l.description,
      l.reference ?? '',
      s.currency,
      major(l.gross),
      major(l.commission),
      major(l.vat),
      major(l.amount),
      major(l.balance),
    ]),
    ['', 'closing_balance', 'Closing balance', '', s.currency, '', '', '', '', major(s.closing.total)],
  ];
  return rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

export function toMajor(minor: bigint, exponent: number): string {
  const neg = minor < 0n;
  const abs = neg ? -minor : minor;
  const unit = 10n ** BigInt(exponent);
  const frac = exponent ? `.${(abs % unit).toString().padStart(exponent, '0')}` : '';
  return `${neg ? '-' : ''}${abs / unit}${frac}`;
}

/** Quotes when needed, and defuses text a spreadsheet would run as a formula. Numbers pass as they are. */
function csvCell(v: string): string {
  let out = v;
  if (/^[=+\-@\t\r]/.test(out) && !/^-?\d+(\.\d+)?$/.test(out)) out = `'${out}`;
  return /[",\r\n]/.test(out) ? `"${out.replace(/"/g, '""')}"` : out;
}

function lagosDateTime(iso: string): string {
  // Lagos is UTC+1 all year (no daylight saving).
  return new Date(Date.parse(iso) + 3_600_000).toISOString().slice(0, 16).replace('T', ' ');
}

function todayInLagos(): string {
  return new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);
}
