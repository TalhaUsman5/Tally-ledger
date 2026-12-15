import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Alert } from '../src/common/alerts.js';
import { FAKE_PAYSTACK_SECRET } from '../src/config.js';
import { parsePaystackWebhook, paystackChargeState, paystackRefundState, paystackTransferState } from '../src/payments/paystack.js';
import { InvalidWebhookError } from '../src/payments/provider.js';
import { computePaystackSignature } from '../src/payments/signature.js';
import { MAX_WEBHOOK_ATTEMPTS } from '../src/webhooks/webhooks.service.js';
import { Client, createTestApp, type TestApp } from './app-helpers.js';

const alerts: Alert[] = [];
let t: TestApp;

beforeAll(async () => {
  t = await createTestApp({ alerts: { send: async (a: Alert) => void alerts.push(a) } });
});
afterAll(async () => {
  await t.close();
});

const signed = (body: unknown) => {
  const raw = Buffer.from(JSON.stringify(body));
  return { raw, headers: { 'x-paystack-signature': computePaystackSignature(raw, FAKE_PAYSTACK_SECRET) } };
};

describe('Paystack adapter', () => {
  it("translates Paystack's statuses, and calls anything unfamiliar pending", () => {
    expect(['success', 'failed', 'abandoned', 'ongoing', 'something_new'].map(paystackChargeState)).toEqual([
      'succeeded', 'failed', 'pending', 'pending', 'pending',
    ]);
    expect(['success', 'failed', 'reversed', 'otp', 'rejected', 'received'].map(paystackTransferState)).toEqual([
      'succeeded', 'failed', 'reversed', 'pending', 'failed', 'pending',
    ]);
    expect(['processed', 'failed', 'needs-attention', 'processing'].map(paystackRefundState)).toEqual([
      'processed', 'failed', 'pending', 'pending',
    ]);
  });

  it('checks the signature, then says what the event is about', () => {
    const parse = (body: unknown) => {
      const { raw, headers } = signed(body);
      return parsePaystackWebhook(raw, headers, FAKE_PAYSTACK_SECRET);
    };
    expect(parse({ event: 'charge.success', data: { id: 7, reference: 'ord-1' } })).toMatchObject({
      dedupeKey: 'charge.success:7',
      subject: { kind: 'charge', reference: 'ord-1' },
    });
    expect(parse({ event: 'transfer.reversed', data: { reference: 'w-1' } }).subject).toEqual({ kind: 'transfer', reference: 'w-1' });
    expect(parse({ event: 'refund.processed', data: { id: 3141 } }).subject).toEqual({ kind: 'refund', reference: '3141' });
    expect(parse({ event: 'subscription.create', data: { id: 1 } }).subject).toBeNull();
    expect(parse({ event: 'transfer.success', data: {} }).subject).toBeNull(); // no reference: nothing to act on

    const { raw } = signed({ event: 'charge.success', data: {} });
    expect(() => parsePaystackWebhook(raw, { 'x-paystack-signature': 'ab'.repeat(64) }, FAKE_PAYSTACK_SECRET)).toThrow(InvalidWebhookError);
    expect(() => parsePaystackWebhook(raw, {}, FAKE_PAYSTACK_SECRET)).toThrow(InvalidWebhookError);
  });

  it('serves webhooks only for the configured provider', async () => {
    const { raw, headers } = signed({ event: 'charge.success', data: { reference: 'x' } });
    await request(t.app.getHttpServer()).post('/webhooks/stripe').set(headers).set('content-type', 'application/json').send(raw.toString()).expect(404);
  });
});

describe('webhook inbox', () => {
  it('gives up after repeated failures, tells staff, and replays once the cause is fixed', async () => {
    const c = await Client.forNewTenant(t);
    const vendorId = await c.vendor();
    const order = await c.post('/v1/orders', { vendorId, currency: 'NGN', amount: '70000', buyerEmail: 'b@example.com' }).expect(201);
    const ops = await c.user(null, 'ops');

    // Paystack says paid, but its verify endpoint doesn't agree yet: every attempt fails.
    const { raw, headers } = signed({ event: 'charge.success', data: { id: 424242, reference: order.body.paystackReference } });
    await request(t.app.getHttpServer()).post('/webhooks/paystack').set(headers).set('content-type', 'application/json').send(raw.toString()).expect(200);
    const event = await t.db.sql.one<{ id: bigint }>(`SELECT id FROM webhook_events WHERE subject_ref = $1`, [order.body.paystackReference]);

    await t.jobs.runAllOnce();
    let listed = (await ops.get('/v1/ops/webhooks').expect(200)).body.data;
    expect(listed).toEqual([
      expect.objectContaining({ id: String(event.id), type: 'charge.success', subjectKind: 'charge', state: 'pending', attempts: 1 }),
    ]);
    expect(listed[0].lastError).toMatch(/not verified/);

    // Skip the backoff: pretend all but the last attempt have happened.
    await t.db.sql.exec(`UPDATE webhook_events SET attempts = $2 - 1, locked_until = NULL WHERE id = $1`, [event.id, MAX_WEBHOOK_ATTEMPTS]);
    await t.jobs.runAllOnce();

    listed = (await ops.get('/v1/ops/webhooks?state=dead').expect(200)).body.data;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ state: 'dead', attempts: MAX_WEBHOOK_ATTEMPTS });
    expect(alerts).toContainEqual(expect.objectContaining({ name: 'webhook_dead_letter', details: expect.objectContaining({ tenantId: c.tenant.id }) }));
    const recon = (await c.get('/v1/reconciliation').expect(200)).body;
    expect(recon.checks.find((x: { name: string }) => x.name === 'webhook_inbox').ok).toBe(false);
    expect(recon.openExceptions).toContainEqual(expect.objectContaining({ kind: 'webhook_dead_letter', reference: `webhook:${event.id}` }));

    // A dead event stays dead: the worker doesn't pick it up again.
    await t.jobs.runAllOnce();
    expect((await ops.get('/v1/ops/webhooks?state=dead').expect(200)).body.data).toHaveLength(1);

    // Another marketplace's staff can't see or replay it.
    const other = await (await Client.forNewTenant(t)).user(null, 'admin');
    expect((await other.get('/v1/ops/webhooks').expect(200)).body.data).toEqual([]);
    await other.post(`/v1/ops/webhooks/${event.id}/replay`, {}, null).expect(404);

    // The cause is fixed (the charge now verifies); staff replay it.
    await t.fake.completeCharge(order.body.paystackReference);
    const replayed = await ops.post(`/v1/ops/webhooks/${event.id}/replay`, {}, null).expect(200);
    expect(replayed.body).toMatchObject({ state: 'pending', attempts: 0, deadAt: null });
    const again = await ops.post(`/v1/ops/webhooks/${event.id}/replay`, {}, null).expect(409);
    expect(again.body.error.code).toBe('webhook_not_dead');

    await t.jobs.runAllOnce();
    expect((await c.get(`/v1/orders/${order.body.id}`)).body.status).toBe('paid');
    expect((await ops.get('/v1/ops/webhooks?state=processed').expect(200)).body.data).toHaveLength(1);
    const audit = (await ops.get('/v1/ops/audit').expect(200)).body.data;
    expect(audit).toContainEqual(expect.objectContaining({ action: 'webhook.replayed', targetType: 'webhook_event', targetId: String(event.id) }));
    const after = (await c.get('/v1/reconciliation').expect(200)).body;
    expect(after.openExceptions).not.toContainEqual(expect.objectContaining({ kind: 'webhook_dead_letter' }));
    await c.expectReconciled();
  });

  it('is for staff only', async () => {
    const c = await Client.forNewTenant(t);
    const vendorId = await c.vendor();
    const vendor = await c.user(vendorId, 'vendor');
    await vendor.get('/v1/ops/webhooks').expect(403);
    await vendor.post('/v1/ops/webhooks/1/replay', {}, null).expect(403);
  });
});
