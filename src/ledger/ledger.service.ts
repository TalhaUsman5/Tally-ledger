import { Injectable } from '@nestjs/common';
import { DatabaseError } from 'pg';
import { canonicalJson, sha256 } from '../common/hash.js';
import { Errors } from '../common/errors.js';
import type { Sql } from '../db/database.js';
import type { AccountRow } from './accounts.service.js';
import {
  type Journal,
  normalSign,
  type PostJournalInput,
  type PostJournalResult,
  type Posting,
  type PostingLine,
} from './ledger.types.js';

interface JournalRow {
  id: string;
  tenant_id: string;
  idempotency_key: string;
  request_hash: Buffer;
  kind: string;
  reverses_id: string | null;
  metadata: Record<string, unknown>;
  effective_at: Date;
  created_at: Date;
}

interface PostingRow {
  id: bigint;
  journal_id: string;
  account_id: string;
  currency: string;
  amount: bigint;
  balance_after: bigint | null;
  account_version: bigint | null;
  created_at: Date;
}

interface BalanceRow {
  account_id: string;
  balance: bigint;
  version: bigint;
  allow_negative: boolean;
}

const toPosting = (r: PostingRow): Posting => ({
  id: r.id,
  accountId: r.account_id,
  currency: r.currency.trim(),
  amount: r.amount,
  balanceAfter: r.balance_after,
  accountVersion: r.account_version,
  createdAt: r.created_at,
});

const toJournal = (r: JournalRow, postings: PostingRow[]): Journal => ({
  id: r.id,
  tenantId: r.tenant_id,
  idempotencyKey: r.idempotency_key,
  kind: r.kind,
  reversesId: r.reverses_id,
  metadata: r.metadata,
  effectiveAt: r.effective_at,
  createdAt: r.created_at,
  postings: postings.map(toPosting),
});

/**
 * The only write path into the ledger.
 *
 * `post` must run inside the caller's transaction, so the journal commits or
 * rolls back together with the business state change that caused it (an
 * order becoming paid, a withdrawal being created, ...).
 */
@Injectable()
export class LedgerService {
  async post(sql: Sql, input: PostJournalInput): Promise<PostJournalResult> {
    const { tenantId, idempotencyKey, kind, lines } = input;

    // 1. Validate the shape before touching anything.
    if (lines.length < 2) throw Errors.validation('A journal needs at least two lines');
    if (lines.some((l) => l.amount === 0n)) throw Errors.validation('Journal lines cannot be zero');

    const accountIds = [...new Set(lines.map((l) => l.accountId))];
    const accountRows = await sql.many<AccountRow>(`SELECT * FROM accounts WHERE id = ANY($1::uuid[])`, [accountIds]);
    const accounts = new Map(accountRows.map((a) => [a.id, a]));
    for (const id of accountIds) {
      if (accounts.get(id)?.tenant_id !== tenantId) throw Errors.notFound(`Account ${id}`);
    }

    const sums = new Map<string, bigint>();
    for (const l of lines) {
      const currency = accounts.get(l.accountId)!.currency;
      sums.set(currency, (sums.get(currency) ?? 0n) + l.amount);
    }
    for (const [currency, sum] of sums) {
      if (sum !== 0n) throw Errors.validation(`Journal does not balance in ${currency.trim()} (off by ${sum})`);
    }

    // 2. Claim the idempotency key. A concurrent transaction holding the same
    //    key makes this INSERT wait on the unique index until it commits or
    //    rolls back, so same-key requests run one after another for free.
    const requestHash = sha256(
      canonicalJson({ kind, reversesId: input.reversesId ?? null, lines: lines.map((l) => [l.accountId, l.amount]) }),
    );
    const journalRow = await sql.maybeOne<JournalRow>(
      `INSERT INTO journal_entries (tenant_id, idempotency_key, request_hash, kind, reverses_id, metadata, effective_at)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, now()))
       ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [tenantId, idempotencyKey, requestHash, kind, input.reversesId ?? null, input.metadata ?? {}, input.effectiveAt ?? null],
    );

    if (!journalRow) {
      const existing = await sql.one<JournalRow>(
        `SELECT * FROM journal_entries WHERE tenant_id = $1 AND idempotency_key = $2`,
        [tenantId, idempotencyKey],
      );
      if (!existing.request_hash.equals(requestHash)) throw Errors.idempotencyKeyReused();
      return { journal: await this.loadJournal(sql, existing), replayed: true };
    }

    // 3. Lock the eager balance rows in a fixed order (by account id) so two
    //    journals touching the same accounts can never deadlock each other.
    const eagerIds = accountIds.filter((id) => accounts.get(id)!.balance_mode === 'eager');
    const balanceRows = eagerIds.length
      ? await sql.many<BalanceRow>(
          `SELECT account_id, balance, version, allow_negative FROM account_balances
           WHERE account_id = ANY($1::uuid[]) ORDER BY account_id FOR UPDATE`,
          [eagerIds],
        )
      : [];
    const balances = new Map(balanceRows.map((b) => [b.account_id, { ...b }]));

    // 4. Apply the lines in order; each eager line gets the next version.
    const rows = lines.map((l: PostingLine) => {
      const account = accounts.get(l.accountId)!;
      const state = balances.get(l.accountId);
      if (!state) return { line: l, currency: account.currency, balanceAfter: null, version: null };
      state.balance += l.amount * normalSign(account.type);
      state.version += 1n;
      return { line: l, currency: account.currency, balanceAfter: state.balance, version: state.version };
    });
    for (const state of balances.values()) {
      if (!state.allow_negative && state.balance < 0n) throw Errors.insufficientFunds(state.account_id);
    }

    const postingRows = await sql.many<PostingRow>(
      `INSERT INTO postings (journal_id, account_id, currency, amount, balance_after, account_version)
       SELECT $1, t.account_id, t.currency, t.amount, t.balance_after, t.version
       FROM unnest($2::uuid[], $3::text[], $4::bigint[], $5::bigint[], $6::bigint[])
         AS t(account_id, currency, amount, balance_after, version)
       RETURNING *`,
      [
        journalRow.id,
        rows.map((r) => r.line.accountId),
        rows.map((r) => r.currency),
        rows.map((r) => r.line.amount.toString()),
        rows.map((r) => r.balanceAfter?.toString() ?? null),
        rows.map((r) => r.version?.toString() ?? null),
      ],
    );

    if (balances.size > 0) {
      const finals = [...balances.values()];
      await sql.exec(
        `UPDATE account_balances ab SET balance = t.balance, version = t.version, updated_at = now()
         FROM unnest($1::uuid[], $2::bigint[], $3::bigint[]) AS t(account_id, balance, version)
         WHERE ab.account_id = t.account_id`,
        [finals.map((s) => s.account_id), finals.map((s) => s.balance.toString()), finals.map((s) => s.version.toString())],
      );
    }

    // 5. Outbox event in the same transaction: no "money moved but nobody heard".
    await sql.exec(`INSERT INTO outbox (tenant_id, topic, payload) VALUES ($1, 'ledger.journal_posted', $2)`, [
      tenantId,
      { journalId: journalRow.id, kind },
    ]);

    postingRows.sort((a, b) => (a.id < b.id ? -1 : 1));
    return { journal: toJournal(journalRow, postingRows), replayed: false };
  }

  /** Posts the exact opposite of a journal. A journal can be reversed once. */
  async reverse(
    sql: Sql,
    input: {
      tenantId: string;
      journalId: string;
      idempotencyKey: string;
      kind: string;
      metadata?: Record<string, unknown>;
      effectiveAt?: Date;
    },
  ): Promise<PostJournalResult> {
    const original = await this.getJournal(sql, input.tenantId, input.journalId);
    try {
      return await this.post(sql, {
        tenantId: input.tenantId,
        idempotencyKey: input.idempotencyKey,
        kind: input.kind,
        reversesId: original.id,
        metadata: { ...input.metadata, reverses: original.id },
        effectiveAt: input.effectiveAt,
        lines: original.postings.map((p) => ({ accountId: p.accountId, amount: -p.amount })),
      });
    } catch (err) {
      if (err instanceof DatabaseError && err.constraint === 'journal_entries_one_reversal') {
        throw Errors.invalidState('already_reversed', `Journal ${original.id} has already been reversed`);
      }
      throw err;
    }
  }

  async getJournal(sql: Sql, tenantId: string, journalId: string): Promise<Journal> {
    const row = await sql.maybeOne<JournalRow>(`SELECT * FROM journal_entries WHERE id = $1 AND tenant_id = $2`, [
      journalId,
      tenantId,
    ]);
    if (!row) throw Errors.notFound('Journal');
    return this.loadJournal(sql, row);
  }

  /** An account statement, newest first, paged with a keyset cursor. */
  async listPostings(
    sql: Sql,
    accountId: string,
    opts: { before?: bigint; limit: number },
  ): Promise<Array<Posting & { journalId: string; kind: string }>> {
    const rows = await sql.many<PostingRow & { kind: string }>(
      `SELECT p.*, j.kind FROM postings p JOIN journal_entries j ON j.id = p.journal_id
       WHERE p.account_id = $1 AND ($2::bigint IS NULL OR p.id < $2)
       ORDER BY p.id DESC LIMIT $3`,
      [accountId, opts.before?.toString() ?? null, opts.limit],
    );
    return rows.map((r) => ({ ...toPosting(r), journalId: r.journal_id, kind: r.kind }));
  }

  private async loadJournal(sql: Sql, row: JournalRow): Promise<Journal> {
    const postings = await sql.many<PostingRow>(`SELECT * FROM postings WHERE journal_id = $1 ORDER BY id`, [row.id]);
    return toJournal(row, postings);
  }
}
