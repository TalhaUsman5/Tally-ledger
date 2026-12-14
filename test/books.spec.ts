import { randomUUID } from 'node:crypto';
import { DatabaseError } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { monthEnd } from '../src/ledger/books.service.js';
import { LedgerService } from '../src/ledger/ledger.service.js';
import type { Account } from '../src/ledger/ledger.types.js';
import { Client, createTestApp, type TestApp } from './app-helpers.js';
import { funding, makeAccount, wallet } from './db-helpers.js';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
});

/** The last day of the month `back` months before this one (UTC). */
function endOfMonthsAgo(back: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back + 1, 0)).toISOString().slice(0, 10);
}
const midMonth = (end: string) => `${end.slice(0, 8)}15`;

async function post(tenantId: string, from: Account, to: Account, amount: bigint, day: string) {
  return t.db.tx((sql) =>
    new LedgerService().post(sql, {
      tenantId,
      idempotencyKey: `test:${randomUUID()}`,
      kind: 'test_funding',
      effectiveAt: new Date(`${day}T12:00:00Z`),
      lines: [
        { accountId: from.id, amount },
        { accountId: to.id, amount: -amount },
      ],
    }),
  );
}

describe('closing the books', () => {
  it('snapshots balances, then refuses entries dated in the closed period', async () => {
    const c = await Client.forNewTenant(t);
    const ops = await c.user(null, 'ops');
    const from = await makeAccount(t.db, c.tenant.id, funding());
    const to = await makeAccount(t.db, c.tenant.id, wallet('ada'));
    const twoAgo = endOfMonthsAgo(2);
    const lastMonth = endOfMonthsAgo(1);
    await post(c.tenant.id, from, to, 100_000n, midMonth(twoAgo));
    await post(c.tenant.id, from, to, 50_000n, midMonth(lastMonth));

    expect((await ops.get('/v1/ops/books').expect(200)).body).toEqual({ closedThrough: null, closableThrough: lastMonth });
    expect((await ops.post('/v1/ops/books/close', { through: midMonth(twoAgo) }, null).expect(400)).body.error.message).toBe('Books close at a month end');
    const early = await ops.post('/v1/ops/books/close', { through: endOfMonthsAgo(0) }, null).expect(409);
    expect(early.body.error.code).toBe('period_not_over');

    const closed = await ops.post('/v1/ops/books/close', { through: twoAgo }, null).expect(200);
    expect(closed.body).toEqual({ closedThrough: twoAgo, accounts: 2 });

    // Back-dating into the closed month is refused; the open period still takes entries.
    const late = await post(c.tenant.id, from, to, 1n, midMonth(twoAgo)).catch((e: unknown) => e);
    expect(late).toBeInstanceOf(DatabaseError);
    expect((late as DatabaseError).constraint).toBe('books_closed');
    await post(c.tenant.id, from, to, 25_000n, `${lastMonth.slice(0, 8)}01`);

    const asOf = async (day: string) => (await c.get(`/v1/accounts/${to.id}/balance?asOf=${day}`).expect(200)).body;
    expect(await asOf(twoAgo)).toMatchObject({ balance: '100000', fromSnapshot: twoAgo });
    expect(await asOf(lastMonth)).toMatchObject({ balance: '175000', fromSnapshot: twoAgo });
    expect(await asOf(endOfMonthsAgo(3))).toMatchObject({ balance: '0', fromSnapshot: null });

    // Forwards only, through the API and underneath it.
    await ops.post('/v1/ops/books/close', { through: lastMonth }, null).expect(200);
    expect((await ops.post('/v1/ops/books/close', { through: twoAgo }, null).expect(409)).body.error.code).toBe('period_closed');
    const reopen = await t.db.sql.exec(`UPDATE tenants SET books_closed_through = $2 WHERE id = $1`, [c.tenant.id, twoAgo]).catch((e: unknown) => e);
    expect((reopen as DatabaseError).constraint).toBe('books_closed');

    const check = async () => (await ops.get('/v1/ops/reconciliation').expect(200)).body.checks.find((x: { name: string }) => x.name === 'closed_periods');
    expect((await check()).ok).toBe(true);
    await t.db.tx(async (sql) => {
      await sql.exec(`ALTER TABLE balance_snapshots DISABLE TRIGGER balance_snapshots_append_only`);
      await sql.exec(`UPDATE balance_snapshots SET balance = balance + 1 WHERE account_id = $1 AND as_of = $2`, [to.id, twoAgo]);
      await sql.exec(`ALTER TABLE balance_snapshots ENABLE TRIGGER balance_snapshots_append_only`);
    });
    expect((await check()).breaks).toHaveLength(1);

    const audit = await ops.get('/v1/ops/audit').expect(200);
    expect(audit.body.data.filter((e: { action: string }) => e.action === 'books.closed').map((e: { targetId: string }) => e.targetId)).toEqual([lastMonth, twoAgo]);
  });

  it('keeps the books open on a tenant that creates back-dated sandbox stores', async () => {
    const c = await Client.forNewTenant(t);
    await t.db.sql.exec(`UPDATE tenants SET sandbox_signups = true WHERE id = $1`, [c.tenant.id]);
    const ops = await c.user(null, 'ops');
    const res = await ops.post('/v1/ops/books/close', { through: endOfMonthsAgo(1) }, null).expect(409);
    expect(res.body.error.code).toBe('books_close_disabled');
  });

  it('knows month ends', () => {
    expect(monthEnd('2024-02-10')).toBe('2024-02-29');
    expect(monthEnd('2026-12-31')).toBe('2026-12-31');
  });
});
