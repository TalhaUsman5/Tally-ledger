import { DatabaseError } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TENANT_ROLE } from '../src/db/database.js';
import { Client, createTestApp, type TestApp } from './app-helpers.js';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
});

const failure = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as DatabaseError);

describe('row-level security', () => {
  it('covers every table that holds tenant data', async () => {
    const tables = await t.db.sql.many<{ table: string; rls: boolean; policies: bigint }>(
      `SELECT c.relname AS table, c.relrowsecurity AS rls,
              (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
       WHERE c.relkind = 'r' AND (
         EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
         OR c.relname IN ('tenants', 'postings', 'account_balances', 'push_tokens'))
       ORDER BY 1`,
    );
    expect(tables.length).toBeGreaterThanOrEqual(18);
    expect(tables.filter((r) => !r.rls || r.policies === 0n).map((r) => r.table)).toEqual([]);
  });

  it("confines a tenant's transaction to its own rows, whatever the query says", async () => {
    const a = await Client.forNewTenant(t);
    const b = await Client.forNewTenant(t);
    for (const c of [a, b]) await c.paidOrder(await c.vendor());

    const seen = await t.db.tx(
      async (sql) => ({
        tenants: await sql.many<{ id: string }>(`SELECT id FROM tenants`),
        orders: await sql.many<{ tenant_id: string }>(`SELECT tenant_id FROM orders`),
        postings: await sql.one<{ n: bigint }>(
          `SELECT count(*) AS n FROM postings p JOIN accounts acc ON acc.id = p.account_id WHERE acc.tenant_id <> $1`,
          [a.tenant.id],
        ),
        otherVendor: await sql.maybeOne(`SELECT id FROM vendors WHERE tenant_id = $1`, [b.tenant.id]),
      }),
      { tenantId: a.tenant.id },
    );
    expect(seen.tenants).toEqual([{ id: a.tenant.id }]);
    expect(seen.orders.length).toBeGreaterThan(0);
    expect(new Set(seen.orders.map((o) => o.tenant_id))).toEqual(new Set([a.tenant.id]));
    expect(seen.postings.n).toBe(0n);
    expect(seen.otherVendor).toBeNull();

    // Writing another tenant's rows is refused, not silently filtered.
    const write = await failure(
      t.db.tenant(a.tenant.id).exec(`INSERT INTO vendors (tenant_id, name) VALUES ($1, 'Smuggled')`, [b.tenant.id]),
    );
    expect(write?.message).toMatch(/row-level security/);
    const update = await t.db.tenant(a.tenant.id).exec(`UPDATE vendors SET name = 'Renamed' WHERE tenant_id = $1`, [b.tenant.id]);
    expect(update).toBe(0);
  });

  it('fails closed: no tenant set is an error, and tables outside the grant are unreadable', async () => {
    const noTenant = await failure(
      t.db.tx(async (sql) => {
        await sql.exec(`SET LOCAL ROLE ${TENANT_ROLE}`);
        return sql.many(`SELECT id FROM orders LIMIT 1`);
      }),
    );
    expect(noTenant).toBeInstanceOf(DatabaseError);

    const a = await Client.forNewTenant(t);
    const webhooks = await failure(t.db.tenant(a.tenant.id).many(`SELECT id FROM webhook_events LIMIT 1`));
    expect(webhooks?.message).toMatch(/permission denied/);
  });

  it('serves the vendor portal through the tenant scope', async () => {
    const c = await Client.forNewTenant(t);
    const vendorId = await c.vendor();
    const order = await c.paidOrder(vendorId);
    await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);
    const me = await c.user(vendorId);
    const activity = await me.get('/v1/me/activity').expect(200);
    expect(activity.body.data.length).toBeGreaterThan(0);
    expect((await me.get('/v1/me/balances').expect(200)).body.balances[0]).toMatchObject({ currency: 'NGN' });
  });
});
