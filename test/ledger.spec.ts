import { randomUUID } from 'node:crypto';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppError } from '../src/common/errors.js';
import type { Database } from '../src/db/database.js';
import { AccountsService } from '../src/ledger/accounts.service.js';
import { LedgerService } from '../src/ledger/ledger.service.js';
import type { Account } from '../src/ledger/ledger.types.js';
import { createTenant, fund, funding, makeAccount, testDatabase, wallet } from './db-helpers.js';

const ledger = new LedgerService();
const accounts = new AccountsService();
let db: Database;

beforeAll(() => {
  db = testDatabase();
});
afterAll(async () => {
  await db.close();
});

/** A transfer of `amount` out of wallet `from` into wallet `to` (both liabilities). */
const transfer = (tenantId: string, key: string, from: Account, to: Account, amount: bigint) =>
  db.tx((sql) =>
    ledger.post(sql, {
      tenantId,
      idempotencyKey: key,
      kind: 'transfer',
      lines: [
        { accountId: from.id, amount },
        { accountId: to.id, amount: -amount },
      ],
    }),
  );

describe('ledger invariants enforced by the database', () => {
  it('rejects an unbalanced journal at COMMIT even when the service is bypassed', async () => {
    const t = await createTenant(db.sql);
    const a = await makeAccount(db, t.id, funding());
    const b = await makeAccount(db, t.id, wallet('b'));
    const attempt = db.tx(async (sql) => {
      const j = await sql.one<{ id: string }>(
        `INSERT INTO journal_entries (tenant_id, idempotency_key, request_hash, kind)
         VALUES ($1, 'raw', '\\x00', 'raw') RETURNING id`,
        [t.id],
      );
      await sql.exec(
        `INSERT INTO postings (journal_id, account_id, currency, amount) VALUES ($1, $2, 'NGN', 100), ($1, $3, 'NGN', -99)`,
        [j.id, a.id, b.id],
      );
    });
    await expect(attempt).rejects.toThrow(/does not balance/);
  });

  it('rejects a posting whose currency differs from its account', async () => {
    const t = await createTenant(db.sql);
    const a = await makeAccount(db, t.id, funding());
    const attempt = db.tx(async (sql) => {
      const j = await sql.one<{ id: string }>(
        `INSERT INTO journal_entries (tenant_id, idempotency_key, request_hash, kind)
         VALUES ($1, 'ccy', '\\x00', 'raw') RETURNING id`,
        [t.id],
      );
      await sql.exec(`INSERT INTO postings (journal_id, account_id, currency, amount) VALUES ($1, $2, 'USD', 1)`, [
        j.id,
        a.id,
      ]);
    });
    await expect(attempt).rejects.toThrow(/foreign key/);
  });

  it('makes postings and journals append-only', async () => {
    const t = await createTenant(db.sql);
    const src = await makeAccount(db, t.id, funding());
    const dst = await makeAccount(db, t.id, wallet('w'));
    await fund(db, t.id, src, dst, 500n);
    await expect(db.sql.exec(`UPDATE postings SET amount = 1 WHERE account_id = $1`, [dst.id])).rejects.toThrow(
      /append-only/,
    );
    await expect(db.sql.exec(`DELETE FROM journal_entries WHERE tenant_id = $1`, [t.id])).rejects.toThrow(/append-only/);
  });

  it('refuses postings added to an existing journal by a later transaction', async () => {
    const t = await createTenant(db.sql);
    const src = await makeAccount(db, t.id, funding());
    const dst = await makeAccount(db, t.id, wallet('w'));
    const { journal } = await db.tx((sql) =>
      ledger.post(sql, {
        tenantId: t.id,
        idempotencyKey: 'k1',
        kind: 'fund',
        lines: [
          { accountId: src.id, amount: 100n },
          { accountId: dst.id, amount: -100n },
        ],
      }),
    );
    const attempt = db.sql.exec(
      `INSERT INTO postings (journal_id, account_id, currency, amount) VALUES ($1, $2, 'NGN', 50), ($1, $3, 'NGN', -50)`,
      [journal.id, src.id, dst.id],
    );
    await expect(attempt).rejects.toThrow(/transaction that created it/);
  });

  it('refuses accounts from another tenant', async () => {
    const t1 = await createTenant(db.sql);
    const t2 = await createTenant(db.sql);
    const mine = await makeAccount(db, t1.id, funding());
    const theirs = await makeAccount(db, t2.id, wallet('x'));
    await expect(transfer(t1.id, 'cross', theirs, mine, 1n)).rejects.toMatchObject({ status: 404 });
  });
});

describe('posting', () => {
  it('keeps a running balance and a gap-free version chain', async () => {
    const t = await createTenant(db.sql);
    const src = await makeAccount(db, t.id, funding());
    const w = await makeAccount(db, t.id, wallet('w'));
    await fund(db, t.id, src, w, 1_000n);
    await fund(db, t.id, src, w, 250n);
    const statement = await ledger.listPostings(db.sql, w.id, { limit: 10 });
    expect(statement.map((p) => [p.balanceAfter, p.accountVersion])).toEqual([
      [1_250n, 2n],
      [1_000n, 1n],
    ]);
    expect(await accounts.balance(db.sql, w)).toBe(1_250n);
  });

  it('rejects an overdraft', async () => {
    const t = await createTenant(db.sql);
    const src = await makeAccount(db, t.id, funding());
    const a = await makeAccount(db, t.id, wallet('a'));
    const b = await makeAccount(db, t.id, wallet('b'));
    await fund(db, t.id, src, a, 100n);
    await expect(transfer(t.id, 'over', a, b, 101n)).rejects.toMatchObject({ code: 'insufficient_funds' });
    expect(await accounts.balance(db.sql, a)).toBe(100n);
  });

  it('balances each currency separately', async () => {
    const t = await createTenant(db.sql);
    const ngn = await makeAccount(db, t.id, funding('ngn'), 'NGN');
    const usd = await makeAccount(db, t.id, funding('usd'), 'USD');
    const lines = [
      { accountId: ngn.id, amount: 1550n },
      { accountId: usd.id, amount: -1550n },
    ];
    await expect(
      db.tx((sql) => ledger.post(sql, { tenantId: t.id, idempotencyKey: 'x', kind: 'bad_fx', lines })),
    ).rejects.toThrow(/does not balance in (NGN|USD)/);
  });

  it('reverses a journal exactly once', async () => {
    const t = await createTenant(db.sql);
    const src = await makeAccount(db, t.id, funding());
    const w = await makeAccount(db, t.id, wallet('w'));
    const { journal } = await db.tx((sql) =>
      ledger.post(sql, {
        tenantId: t.id,
        idempotencyKey: 'to-reverse',
        kind: 'fund',
        lines: [
          { accountId: src.id, amount: 300n },
          { accountId: w.id, amount: -300n },
        ],
      }),
    );
    await db.tx((sql) => ledger.reverse(sql, { tenantId: t.id, journalId: journal.id, idempotencyKey: 'rev-1', kind: 'rev' }));
    expect(await accounts.balance(db.sql, w)).toBe(0n);
    const again = db.tx((sql) =>
      ledger.reverse(sql, { tenantId: t.id, journalId: journal.id, idempotencyKey: 'rev-2', kind: 'rev' }),
    );
    await expect(again).rejects.toMatchObject({ code: 'already_reversed' });
  });
});

describe('idempotency', () => {
  it('returns the original journal when the key is replayed', async () => {
    const t = await createTenant(db.sql);
    const src = await makeAccount(db, t.id, funding());
    const a = await makeAccount(db, t.id, wallet('a'));
    const b = await makeAccount(db, t.id, wallet('b'));
    await fund(db, t.id, src, a, 1_000n);
    const first = await transfer(t.id, 'pay-1', a, b, 400n);
    const second = await transfer(t.id, 'pay-1', a, b, 400n);
    expect(second.replayed).toBe(true);
    expect(second.journal.id).toBe(first.journal.id);
    expect(await accounts.balance(db.sql, a)).toBe(600n);
  });

  it('rejects the same key with a different request', async () => {
    const t = await createTenant(db.sql);
    const src = await makeAccount(db, t.id, funding());
    const a = await makeAccount(db, t.id, wallet('a'));
    const b = await makeAccount(db, t.id, wallet('b'));
    await fund(db, t.id, src, a, 1_000n);
    await transfer(t.id, 'pay-2', a, b, 400n);
    await expect(transfer(t.id, 'pay-2', a, b, 401n)).rejects.toMatchObject({ code: 'idempotency_key_reused' });
  });

  it('posts once when 20 identical requests race', async () => {
    const t = await createTenant(db.sql);
    const src = await makeAccount(db, t.id, funding());
    const a = await makeAccount(db, t.id, wallet('a'));
    const b = await makeAccount(db, t.id, wallet('b'));
    await fund(db, t.id, src, a, 1_000n);
    const results = await Promise.all(Array.from({ length: 20 }, () => transfer(t.id, 'race', a, b, 100n)));
    expect(new Set(results.map((r) => r.journal.id)).size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await accounts.balance(db.sql, a)).toBe(900n);
  });
});

describe('concurrency', () => {
  it('lets exactly 10 of 50 parallel ₦100 debits through a ₦1,000 balance', async () => {
    const t = await createTenant(db.sql);
    const src = await makeAccount(db, t.id, funding());
    const a = await makeAccount(db, t.id, wallet('a'));
    const sink = await makeAccount(db, t.id, wallet('sink'));
    await fund(db, t.id, src, a, 1_000n);

    const outcomes = await Promise.allSettled(
      Array.from({ length: 50 }, (_, i) => transfer(t.id, `debit-${i}`, a, sink, 100n)),
    );
    const ok = outcomes.filter((o) => o.status === 'fulfilled');
    const failed = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
    expect(ok).toHaveLength(10);
    expect(failed.every((f) => f.reason instanceof AppError && f.reason.code === 'insufficient_funds')).toBe(true);
    expect(await accounts.balance(db.sql, a)).toBe(0n);

    const versions = await db.sql.many<{ account_version: bigint }>(
      `SELECT account_version FROM postings WHERE account_id = $1 ORDER BY account_version`,
      [a.id],
    );
    expect(versions.map((v) => v.account_version)).toEqual(Array.from({ length: 11 }, (_, i) => BigInt(i + 1)));
  });

  it('does not deadlock when transfers run in opposite directions', async () => {
    const t = await createTenant(db.sql);
    const src = await makeAccount(db, t.id, funding());
    const a = await makeAccount(db, t.id, wallet('a'));
    const b = await makeAccount(db, t.id, wallet('b'));
    await fund(db, t.id, src, a, 10_000n);
    await fund(db, t.id, src, b, 10_000n);
    await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        i % 2 ? transfer(t.id, `ab-${i}`, a, b, 7n) : transfer(t.id, `ba-${i}`, b, a, 7n),
      ),
    );
    expect((await accounts.balance(db.sql, a)) + (await accounts.balance(db.sql, b))).toBe(20_000n);
  });

  it('keeps every invariant under random concurrent transfers (property-based)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ from: fc.nat(3), to: fc.nat(3), amount: fc.bigInt(1n, 400n) }), {
          minLength: 1,
          maxLength: 30,
        }),
        async (ops) => {
          const t = await createTenant(db.sql);
          const src = await makeAccount(db, t.id, funding());
          const wallets = await Promise.all([0, 1, 2, 3].map((i) => makeAccount(db, t.id, wallet(`w${i}`))));
          for (const w of wallets) await fund(db, t.id, src, w, 500n);

          await Promise.allSettled(
            ops
              .filter((op) => op.from !== op.to)
              .map((op) => transfer(t.id, randomUUID(), wallets[op.from]!, wallets[op.to]!, op.amount)),
          );

          const balances = await Promise.all(wallets.map((w) => accounts.balance(db.sql, w)));
          expect(balances.every((b) => b >= 0n)).toBe(true);
          expect(balances.reduce((x, y) => x + y, 0n)).toBe(2_000n);
          const trial = await db.sql.one<{ total: bigint }>(
            `SELECT COALESCE(SUM(p.amount), 0)::bigint AS total FROM postings p JOIN accounts a ON a.id = p.account_id WHERE a.tenant_id = $1`,
            [t.id],
          );
          expect(trial.total).toBe(0n);
        },
      ),
      { numRuns: 15 },
    );
  });
});
