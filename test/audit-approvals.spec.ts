import { DatabaseError } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, createTestApp, type TestApp, type UserClient } from './app-helpers.js';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
});

async function setup() {
  const c = await Client.forNewTenant(t);
  const vendorId = await c.vendor();
  const order = await c.paidOrder(vendorId, '1000000');
  await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);
  await c.releasePayouts(); // vendor available: ₦9,000
  const maker = await c.user(null, 'ops');
  const checker = await c.user(null, 'admin');
  return { c, vendorId, maker, checker };
}

const adjust = (u: UserClient, vendorId: string, amount: string, direction: 'credit' | 'debit') =>
  u.post('/v1/ops/adjustments', { vendorId, currency: 'NGN', amount, direction, memo: 'Goodwill for a late delivery' });

describe('maker-checker adjustments', () => {
  it('moves money only when a second person approves', async () => {
    const { c, vendorId, maker, checker } = await setup();
    const req = await adjust(maker, vendorId, '50000', 'credit').expect(201);
    expect(req.body).toMatchObject({ status: 'pending', journalId: null, adjustment: { amount: '50000', direction: 'credit' } });
    expect(await c.balances(vendorId)).toMatchObject({ available: '900000' });

    const self = await maker.post(`/v1/ops/approvals/${req.body.id}/approve`, {}, null).expect(403);
    expect(self.body.error.code).toBe('four_eyes');

    const ok = await checker.post(`/v1/ops/approvals/${req.body.id}/approve`, { note: 'Checked the delivery log' }, null).expect(200);
    expect(ok.body).toMatchObject({ status: 'approved', decisionNote: 'Checked the delivery log' });
    expect(ok.body.journalId).toMatch(/^[0-9a-f-]{36}$/);
    expect(await c.balances(vendorId)).toMatchObject({ available: '950000' });

    const twice = await checker.post(`/v1/ops/approvals/${req.body.id}/approve`, {}, null).expect(409);
    expect(twice.body.error.code).toBe('approval_not_pending');
    expect((await c.get(`/v1/ops/approvals?status=approved`)).status).toBe(403); // the API key is not staff
    expect((await maker.get('/v1/ops/approvals?status=approved').expect(200)).body.data).toHaveLength(1);
    await c.expectReconciled();
  });

  it('keeps a request pending when its debit would overdraw the vendor, and lets it be rejected', async () => {
    const { c, vendorId, maker, checker } = await setup();
    const req = await adjust(maker, vendorId, '5000000', 'debit').expect(201);
    const refused = await checker.post(`/v1/ops/approvals/${req.body.id}/approve`, {}, null).expect(422);
    expect(refused.body.error.code).toBe('insufficient_funds');
    const rejected = await checker.post(`/v1/ops/approvals/${req.body.id}/reject`, { note: 'Too large' }, null).expect(200);
    expect(rejected.body.status).toBe('rejected');
    expect(await c.balances(vendorId)).toMatchObject({ available: '900000' });
  });

  it('lapses requests nobody decides in time', async () => {
    const { vendorId, maker, checker } = await setup();
    const req = await adjust(maker, vendorId, '1000', 'credit').expect(201);
    await t.db.sql.exec(`UPDATE approval_requests SET expires_at = now() - interval '1 second' WHERE id = $1`, [req.body.id]);
    const late = await checker.post(`/v1/ops/approvals/${req.body.id}/approve`, {}, null).expect(409);
    expect(late.body.error.code).toBe('approval_expired');
    const listed = await maker.get('/v1/ops/approvals?status=expired').expect(200);
    expect(listed.body.data.map((a: { id: string }) => a.id)).toEqual([req.body.id]);
  });

  it('is enforced by the database too: the requester cannot approve, however the row is written', async () => {
    const { vendorId, maker } = await setup();
    const req = await adjust(maker, vendorId, '1000', 'credit').expect(201);
    const err = await t.db.sql
      .exec(
        `UPDATE approval_requests SET status = 'approved', decided_by = requested_by, journal_id = (SELECT id FROM journal_entries LIMIT 1) WHERE id = $1`,
        [req.body.id],
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DatabaseError);
    expect((err as DatabaseError).constraint).toBe('four_eyes');
  });

  it('keeps vendors out', async () => {
    const { c, vendorId } = await setup();
    const vendor = await c.user(vendorId);
    await adjust(vendor, vendorId, '1000', 'credit').expect(403);
  });
});

describe('audit trail', () => {
  it('records sensitive actions in a hash chain that reconciliation verifies', async () => {
    const { c, vendorId, maker, checker } = await setup();
    const req = await adjust(maker, vendorId, '2500', 'credit').set('X-Request-Id', 'req-audit-1').expect(201);
    await checker.post(`/v1/ops/approvals/${req.body.id}/approve`, {}, null).expect(200);

    const trail = await maker.get('/v1/ops/audit').expect(200);
    const actions = trail.body.data.map((e: { action: string }) => e.action).reverse();
    expect(actions).toEqual(['vendor.created', 'user.created', 'user.created', 'approval.requested', 'approval.approved']);
    const seqs = trail.body.data.map((e: { seq: string }) => Number(e.seq)).reverse();
    expect(seqs).toEqual([1, 2, 3, 4, 5]);
    const requested = trail.body.data.find((e: { action: string }) => e.action === 'approval.requested');
    expect(requested).toMatchObject({ requestId: 'request:req-audit-1', targetId: req.body.id, details: { memo: 'Goodwill for a late delivery' } });
    const head = await maker.get('/v1/ops/audit/head').expect(200);
    expect(head.body).toEqual({ seq: '5', hash: trail.body.data[0].hash });

    const chain = async () => (await maker.get('/v1/ops/reconciliation').expect(200)).body.checks.find((x: { name: string }) => x.name === 'audit_chain');
    expect((await chain()).ok).toBe(true);

    // Append-only for the application...
    const edit = await t.db.sql.exec(`UPDATE audit_events SET actor = 'system' WHERE tenant_id = $1`, [c.tenant.id]).catch((e: unknown) => e);
    expect((edit as DatabaseError).message).toBe('audit_events is append-only');

    // ...and evident when someone with more power edits history anyway.
    const tamper = (sql: string) =>
      t.db.tx(async (s) => {
        await s.exec(`ALTER TABLE audit_events DISABLE TRIGGER audit_events_append_only`);
        await s.exec(sql, [c.tenant.id]);
        await s.exec(`ALTER TABLE audit_events ENABLE TRIGGER audit_events_append_only`);
      });
    await tamper(`UPDATE audit_events SET details = details || '{"amount": "2500000"}' WHERE tenant_id = $1 AND seq = 4`);
    expect((await chain()).breaks).toEqual([{ seq: '4', problem: 'contents changed after it was written' }]);
    await tamper(`UPDATE audit_events SET details = details || '{"amount": "2500"}' WHERE tenant_id = $1 AND seq = 4`);
    expect((await chain()).ok).toBe(true);
    await tamper(`DELETE FROM audit_events WHERE tenant_id = $1 AND seq = 3`);
    expect((await chain()).breaks[0]).toMatchObject({ seq: '4', problem: 'gap or reordering before this event' });
  });
});
