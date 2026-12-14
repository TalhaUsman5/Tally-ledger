import { DatabaseError } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canTransition, MACHINES } from '../src/marketplace/state-machines.js';
import { Client, createTestApp, type TestApp } from './app-helpers.js';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
});

async function fundedVendor(c: Client) {
  const vendorId = await c.vendor();
  const order = await c.paidOrder(vendorId, '1000000');
  await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);
  await c.releasePayouts();
  return { vendorId, orderId: order.id as string };
}

describe('state machines', () => {
  it('declares in code exactly the transitions the database enforces', async () => {
    const rows = await t.db.sql.many<{ entity: string; from_status: string | null; to_status: string }>(
      `SELECT entity, from_status, to_status FROM status_transitions_allowed`,
    );
    const inDb = rows.map((r) => `${r.entity}: ${r.from_status ?? '(new)'} -> ${r.to_status}`).sort();
    const inCode = Object.entries(MACHINES)
      .flatMap(([entity, m]) => [
        ...m.initial.map((s) => `${entity}: (new) -> ${s}`),
        ...Object.entries(m.next as Record<string, readonly string[]>).flatMap(([from, tos]) => tos.map((to) => `${entity}: ${from} -> ${to}`)),
      ])
      .sort();
    expect(inDb).toEqual(inCode);
    expect(canTransition('withdrawal', 'completed', 'reversed')).toBe(true);
    expect(canTransition('withdrawal', 'failed', 'completed')).toBe(false);
  });

  it('refuses an illegal status change from any code path, and logs nothing for it', async () => {
    const c = await Client.forNewTenant(t);
    const { orderId } = await fundedVendor(c);
    const before = await t.db.sql.one<{ n: bigint }>(`SELECT count(*) AS n FROM status_transitions WHERE entity_id = $1`, [orderId]);

    const err = await t.db.sql.exec(`UPDATE orders SET status = 'paid' WHERE id = $1`, [orderId]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DatabaseError);
    expect((err as DatabaseError).message).toBe('illegal order status change: settled -> paid');
    expect((err as DatabaseError).constraint).toBe('status_transition');

    const after = await t.db.sql.one<{ n: bigint }>(`SELECT count(*) AS n FROM status_transitions WHERE entity_id = $1`, [orderId]);
    expect(after.n).toBe(before.n);
  });

  it('logs every step of a withdrawal with what caused it; the vendor sees the steps, the tenant also sees the cause', async () => {
    const c = await Client.forNewTenant(t);
    const { vendorId, orderId } = await fundedVendor(c);
    const me = await c.user(vendorId);

    const w = await me.post('/v1/me/withdrawals', { currency: 'NGN', amount: '200000' }).set('X-Request-Id', 'req-withdraw-1').expect(201);
    await c.dev(`/paystack/transfers/${w.body.id}/success`).expect(200);
    await t.jobs.runAllOnce();
    // ...and later the bank sends it back.
    await c.dev(`/paystack/transfers/${w.body.id}/reversed`).expect(200);
    await t.jobs.runAllOnce();

    const tenantView = await c.get(`/v1/withdrawals/${w.body.id}/history`).expect(200);
    expect(tenantView.body.data.map((s: { from: string | null; to: string }) => `${s.from ?? '(new)'} -> ${s.to}`)).toEqual([
      '(new) -> funds_held',
      'funds_held -> transfer_pending',
      'transfer_pending -> completed',
      'completed -> reversed',
    ]);
    expect(tenantView.body.data[0].by).toBe('request:req-withdraw-1');
    expect(tenantView.body.data[1].by).toBe('request:req-withdraw-1');
    expect(tenantView.body.data[3].reason).toBe('transfer reversed after success');

    const vendorView = await me.get(`/v1/me/withdrawals/${w.body.id}/history`).expect(200);
    expect(vendorView.body.data).toHaveLength(4);
    expect(vendorView.body.data[0]).not.toHaveProperty('by');

    // Scoped: another vendor of the same tenant, and another tenant, get a 404.
    const other = await c.user(await c.vendor('Someone Else'));
    await other.get(`/v1/me/withdrawals/${w.body.id}/history`).expect(404);
    const stranger = await Client.forNewTenant(t);
    await stranger.get(`/v1/withdrawals/${w.body.id}/history`).expect(404);

    const order = await c.get(`/v1/orders/${orderId}/history`).expect(200);
    expect(order.body.data.map((s: { to: string }) => s.to)).toEqual(['awaiting_payment', 'paid', 'settled']);
    await c.expectReconciled();
  });
});
