import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WithdrawalsService } from '../src/marketplace/withdrawals.service.js';
import { Client, createTestApp, type TestApp } from './app-helpers.js';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
});

describe('marketplace lifecycle: escrow → settlement → refund window → payout → withdrawal', () => {
  it('moves every kobo to the right place and reconciles', async () => {
    const c = await Client.forNewTenant(t, { commissionBps: 1000 });
    const vendorId = await c.vendor();

    // 1. Buyer pays ₦10,000. Paystack delivers the webhook three times.
    const order = await c
      .post('/v1/orders', { vendorId, currency: 'NGN', amount: '1000000', buyerEmail: 'b@example.com' })
      .expect(201);
    expect(order.body.authorizationUrl).toMatch(/^https:\/\//);
    const delivered = await c.dev(`/paystack/charges/${order.body.paystackReference}/succeed`, { deliveries: 3 }).expect(200);
    expect(delivered.body).toMatchObject({ deliveries: 3, stored: 1 });
    await t.jobs.runAllOnce();
    const paid = await c.get(`/v1/orders/${order.body.id}`).expect(200);
    expect(paid.body).toMatchObject({ status: 'paid', paystackFee: '15000' });

    // 2. Partial refund of ₦1,000 straight from escrow.
    const r1 = await c.post(`/v1/orders/${order.body.id}/refunds`, { amount: '100000' }).expect(201);
    expect(r1.body).toMatchObject({ status: 'processing', stage: 'escrow' });
    await c.dev(`/paystack/refunds/${r1.body.providerRefundId}/processed`).expect(200);
    await t.jobs.runAllOnce();
    expect((await c.get(`/v1/refunds/${r1.body.id}`)).body.status).toBe('processed');

    // 3. Fulfil: ₦9,000 leaves escrow; 10% commission; vendor share is pending.
    const settled = await c.post(`/v1/orders/${order.body.id}/fulfil`).expect(200);
    expect(settled.body.status).toBe('settled');
    expect(await c.balances(vendorId)).toMatchObject({ pending: '810000', available: '0' });

    // 4. Refund ₦3,000 inside the refund window: clawed back pro rata
    //    (90% from the vendor's pending share, 10% from commission).
    const r2 = await c.post(`/v1/orders/${order.body.id}/refunds`, { amount: '300000' }).expect(201);
    expect(r2.body).toMatchObject({ stage: 'settled', vendorPart: '270000', feePart: '30000' });
    expect(await c.balances(vendorId)).toMatchObject({ pending: '540000' });
    await c.dev(`/paystack/refunds/${r2.body.providerRefundId}/processed`).expect(200);
    await t.jobs.runAllOnce();

    // 5. Refund window ends: pending becomes available. Later refunds are refused.
    await c.releasePayouts();
    expect(await c.balances(vendorId)).toMatchObject({ pending: '0', available: '540000' });
    const late = await c.post(`/v1/orders/${order.body.id}/refunds`, { amount: '100' }).expect(409);
    expect(late.body.error.code).toBe('refund_window_closed');

    // 6. Vendor withdraws ₦2,000; Paystack confirms.
    const w = await c.post(`/v1/vendors/${vendorId}/withdrawals`, { currency: 'NGN', amount: '200000' }).expect(201);
    expect(w.body.status).toBe('transfer_pending');
    expect(await c.balances(vendorId)).toMatchObject({ available: '340000' });
    await c.dev(`/paystack/transfers/${w.body.id}/success`, { deliveries: 2 }).expect(200);
    await t.jobs.runAllOnce();
    expect((await c.get(`/v1/withdrawals/${w.body.id}`)).body.status).toBe('completed');

    await c.expectReconciled();
  });
});

describe('HTTP idempotency', () => {
  it('replays the stored response, rejects a changed body, requires the header', async () => {
    const c = await Client.forNewTenant(t);
    const vendorId = await c.vendor();
    const key = randomUUID();
    const body = { vendorId, currency: 'NGN', amount: '50000', buyerEmail: 'b@example.com' };
    const first = await c.post('/v1/orders', body, key).expect(201);
    const again = await c.post('/v1/orders', body, key).expect(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body).toEqual(first.body);

    const changed = await c.post('/v1/orders', { ...body, amount: '50001' }, key).expect(422);
    expect(changed.body.error.code).toBe('idempotency_key_reused');

    const missing = await c.post('/v1/orders', body, null).expect(400);
    expect(missing.body.error.code).toBe('idempotency_key_required');
  });

  it('creates one order when 10 identical requests race', async () => {
    const c = await Client.forNewTenant(t);
    const vendorId = await c.vendor();
    const key = randomUUID();
    const body = { vendorId, currency: 'NGN', amount: '50000', buyerEmail: 'b@example.com' };
    const responses = await Promise.all(Array.from({ length: 10 }, () => c.post('/v1/orders', body, key)));
    expect(responses.every((r) => r.status === 201 || r.status === 409)).toBe(true);
    const ids = new Set(responses.filter((r) => r.status === 201).map((r) => r.body.id));
    expect(ids.size).toBe(1);
    const count = await t.db.sql.one<{ n: bigint }>(`SELECT count(*) AS n FROM orders WHERE tenant_id = $1`, [c.tenant.id]);
    expect(count.n).toBe(1n);
  });

  it('releases the key after a provider outage so the retry succeeds', async () => {
    const c = await Client.forNewTenant(t);
    const vendorId = await c.vendor();
    const key = randomUUID();
    const body = { vendorId, currency: 'NGN', amount: '50000', buyerEmail: 'b@example.com' };
    t.fake.injectFault('initializeCharge', 'unavailable');
    const failed = await c.post('/v1/orders', body, key).expect(503);
    expect(failed.body.error.code).toBe('provider_unavailable');
    const retried = await c.post('/v1/orders', body, key).expect(201);
    expect(retried.body.authorizationUrl).toBeTruthy();
  });

  it('stores a 4xx answer and replays it', async () => {
    const c = await Client.forNewTenant(t);
    const vendorId = await c.vendor();
    const key = randomUUID();
    const first = await c.post(`/v1/vendors/${vendorId}/withdrawals`, { currency: 'NGN', amount: '100' }, key).expect(422);
    expect(first.body.error.code).toBe('insufficient_funds');
    const again = await c.post(`/v1/vendors/${vendorId}/withdrawals`, { currency: 'NGN', amount: '100' }, key).expect(422);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body).toEqual(first.body);
  });
});

describe('webhooks', () => {
  it('rejects a bad signature', async () => {
    const res = await request(t.app.getHttpServer())
      .post('/webhooks/paystack')
      .set('x-paystack-signature', 'deadbeef')
      .send({ event: 'charge.success', data: { reference: 'x' } });
    expect(res.status).toBe(401);
  });

  it('does not credit a charge the provider cannot verify, and retries later', async () => {
    const c = await Client.forNewTenant(t);
    const vendorId = await c.vendor();
    const order = await c.post('/v1/orders', { vendorId, currency: 'NGN', amount: '70000', buyerEmail: 'b@example.com' }).expect(201);
    // Deliver a correctly signed webhook without the fake marking the charge paid.
    const { computePaystackSignature } = await import('../src/payments/signature.js');
    const raw = JSON.stringify({ event: 'charge.success', data: { id: 99, reference: order.body.paystackReference } });
    await request(t.app.getHttpServer())
      .post('/webhooks/paystack')
      .set('content-type', 'application/json')
      .set('x-paystack-signature', computePaystackSignature(raw, 'sk_test_fake_paystack_secret'))
      .send(raw)
      .expect(200);
    await t.jobs.runAllOnce();
    expect((await c.get(`/v1/orders/${order.body.id}`)).body.status).toBe('awaiting_payment');
    const event = await t.db.sql.one<{ processed_at: Date | null; last_error: string }>(
      `SELECT processed_at, last_error FROM webhook_events WHERE payload->'data'->>'reference' = $1`,
      [order.body.paystackReference],
    );
    expect(event.processed_at).toBeNull();
    expect(event.last_error).toMatch(/not verified/);
  });
});

describe('withdrawal failure modes', () => {
  async function vendorWithAvailable(c: Client, amount = '500000') {
    const vendorId = await c.vendor();
    const order = await c.paidOrder(vendorId, amount);
    await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);
    await c.releasePayouts();
    return vendorId;
  }

  it('timeout after Paystack accepted: keeps the hold, then settles from verify', async () => {
    const c = await Client.forNewTenant(t, { commissionBps: 0 });
    const vendorId = await vendorWithAvailable(c);
    t.fake.injectFault('initiateTransfer', 'lost_response');
    const w = await c.post(`/v1/vendors/${vendorId}/withdrawals`, { currency: 'NGN', amount: '200000' }).expect(201);
    expect(w.body.status).toBe('unknown');
    expect(await c.balances(vendorId)).toMatchObject({ available: '300000' }); // still held, not released

    const service = t.app.get(WithdrawalsService);
    expect((await service.syncFromProvider(w.body.id))!.status).toBe('unknown'); // Paystack: pending
    await t.fake.setTransferStatus(w.body.id, 'success');
    expect((await service.syncFromProvider(w.body.id))!.status).toBe('completed');
    expect(await t.fake.transfer(w.body.id)).not.toBeNull();
    await c.expectReconciled();
  });

  it('timeout before Paystack saw it: resubmits with the same reference', async () => {
    const c = await Client.forNewTenant(t, { commissionBps: 0 });
    const vendorId = await vendorWithAvailable(c);
    t.fake.injectFault('initiateTransfer', 'unavailable');
    const w = await c.post(`/v1/vendors/${vendorId}/withdrawals`, { currency: 'NGN', amount: '100000' }).expect(201);
    expect(w.body.status).toBe('unknown');
    const synced = await t.app.get(WithdrawalsService).syncFromProvider(w.body.id);
    expect(synced!.status).toBe('transfer_pending');
    expect(await t.fake.transfer(w.body.id)).not.toBeNull();
  });

  it('definite rejection: releases the hold', async () => {
    const c = await Client.forNewTenant(t, { commissionBps: 0 });
    const vendorId = await vendorWithAvailable(c);
    t.fake.injectFault('initiateTransfer', 'reject');
    const w = await c.post(`/v1/vendors/${vendorId}/withdrawals`, { currency: 'NGN', amount: '100000' }).expect(201);
    expect(w.body.status).toBe('failed');
    expect(await c.balances(vendorId)).toMatchObject({ available: '500000' });
    await c.expectReconciled();
  });

  it('reversal after success: credits the vendor back', async () => {
    const c = await Client.forNewTenant(t, { commissionBps: 0 });
    const vendorId = await vendorWithAvailable(c);
    const w = await c.post(`/v1/vendors/${vendorId}/withdrawals`, { currency: 'NGN', amount: '100000' }).expect(201);
    await c.dev(`/paystack/transfers/${w.body.id}/success`);
    await t.jobs.runAllOnce();
    await c.dev(`/paystack/transfers/${w.body.id}/reversed`);
    await t.jobs.runAllOnce();
    expect((await c.get(`/v1/withdrawals/${w.body.id}`)).body.status).toBe('reversed');
    expect(await c.balances(vendorId)).toMatchObject({ available: '500000' });
    await c.expectReconciled();
  });

  it('never overdraws under 20 concurrent withdrawals', async () => {
    const c = await Client.forNewTenant(t, { commissionBps: 0 });
    const vendorId = await vendorWithAvailable(c, '500000');
    const results = await Promise.all(
      Array.from({ length: 20 }, () => c.post(`/v1/vendors/${vendorId}/withdrawals`, { currency: 'NGN', amount: '100000' })),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(5);
    expect(results.filter((r) => r.status === 422)).toHaveLength(15);
    expect(await c.balances(vendorId)).toMatchObject({ available: '0' });
    await c.expectReconciled();
  });
});

describe('refund edge cases', () => {
  it('a failed post-settlement refund restores the vendor share and commission', async () => {
    const c = await Client.forNewTenant(t, { commissionBps: 1000 });
    const vendorId = await c.vendor();
    const order = await c.paidOrder(vendorId, '1000000');
    await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);
    const r = await c.post(`/v1/orders/${order.id}/refunds`, { amount: '333333' }).expect(201);
    expect(await c.balances(vendorId)).toMatchObject({ pending: String(900000n - BigInt(r.body.vendorPart)) });
    await c.dev(`/paystack/refunds/${r.body.providerRefundId}/failed`);
    await t.jobs.runAllOnce();
    expect((await c.get(`/v1/refunds/${r.body.id}`)).body.status).toBe('failed');
    expect(await c.balances(vendorId)).toMatchObject({ pending: '900000' });
    expect((await c.get(`/v1/orders/${order.id}`)).body.refundedAmount).toBe('0');
    await c.expectReconciled();
  });

  it('three partial refunds of a third each return exactly the vendor share and the commission', async () => {
    const c = await Client.forNewTenant(t, { commissionBps: 1250 });
    const vendorId = await c.vendor();
    const order = await c.paidOrder(vendorId, '1000001');
    await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);
    for (const amount of ['333333', '333334', '333334']) {
      const r = await c.post(`/v1/orders/${order.id}/refunds`, { amount }).expect(201);
      await c.dev(`/paystack/refunds/${r.body.providerRefundId}/processed`);
    }
    await t.jobs.runAllOnce();
    expect(await c.balances(vendorId)).toMatchObject({ pending: '0' });
    await c.expectReconciled();
  });

  it('an unknown refund outcome is escalated and blocks the payout', async () => {
    const c = await Client.forNewTenant(t, { commissionBps: 0 });
    const vendorId = await c.vendor();
    const order = await c.paidOrder(vendorId, '400000');
    await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);
    t.fake.injectFault('createRefund', 'unavailable');
    const r = await c.post(`/v1/orders/${order.id}/refunds`, { amount: '100000' }).expect(201);
    expect(r.body.status).toBe('needs_review');
    await c.releasePayouts();
    expect(await c.balances(vendorId)).toMatchObject({ pending: '300000', available: '0' });
    const recon = await c.get('/v1/reconciliation').expect(200);
    expect(recon.body.openExceptions.map((e: { kind: string }) => e.kind)).toContain('refund_outcome_unknown');
  });

  it('refuses to over-refund and to fulfil while a refund is in flight', async () => {
    const c = await Client.forNewTenant(t);
    const vendorId = await c.vendor();
    const order = await c.paidOrder(vendorId, '100000');
    const over = await c.post(`/v1/orders/${order.id}/refunds`, { amount: '100001' }).expect(422);
    expect(over.body.error.code).toBe('refund_exceeds_refundable');
    await c.post(`/v1/orders/${order.id}/refunds`, { amount: '1000' }).expect(201);
    const blocked = await c.post(`/v1/orders/${order.id}/fulfil`).expect(409);
    expect(blocked.body.error.code).toBe('refund_in_progress');
  });
});

describe('multi-currency', () => {
  it('converts NGN to USD through FX trading accounts; every currency balances', async () => {
    const c = await Client.forNewTenant(t, { commissionBps: 0 });
    const vendorId = await c.vendor();
    const order = await c.paidOrder(vendorId, '1550000');
    await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);
    await c.releasePayouts();

    // ₦1,550 at 1550 NGN/USD less a 1% spread = $0.99
    const quote = await c.post(`/v1/vendors/${vendorId}/fx-quotes`, { from: 'NGN', to: 'USD', amount: '155000' }, null).expect(201);
    expect(quote.body).toMatchObject({ fromAmount: '155000', toAmount: '99' });
    const conv = await c.post(`/v1/vendors/${vendorId}/fx-conversions`, { quoteId: quote.body.id }).expect(201);
    const again = await c.post(`/v1/vendors/${vendorId}/fx-conversions`, { quoteId: quote.body.id }).expect(201);
    expect(again.body.journalId).toBe(conv.body.journalId); // a quote executes once

    expect(await c.balances(vendorId, 'NGN')).toMatchObject({ available: '1395000' });
    expect(await c.balances(vendorId, 'USD')).toMatchObject({ available: '99' });
    await c.expectReconciled();
  });

  it('settles a USD order end to end', async () => {
    const c = await Client.forNewTenant(t, { commissionBps: 500 });
    const vendorId = await c.vendor();
    const order = await c.paidOrder(vendorId, '2500', 'USD');
    await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);
    expect(await c.balances(vendorId, 'USD')).toMatchObject({ pending: '2375' });
    await c.expectReconciled();
  });

  it('refuses an expired quote', async () => {
    const c = await Client.forNewTenant(t, { commissionBps: 0 });
    const vendorId = await c.vendor();
    const quote = await c.post(`/v1/vendors/${vendorId}/fx-quotes`, { from: 'NGN', to: 'USD', amount: '155000' }, null).expect(201);
    await t.db.sql.exec(`UPDATE fx_quotes SET expires_at = now() - interval '1 second' WHERE id = $1`, [quote.body.id]);
    const res = await c.post(`/v1/vendors/${vendorId}/fx-conversions`, { quoteId: quote.body.id }).expect(409);
    expect(res.body.error.code).toBe('quote_expired');
  });
});

describe('tenancy and validation', () => {
  it('hides one tenant’s data from another', async () => {
    const a = await Client.forNewTenant(t);
    const b = await Client.forNewTenant(t);
    const vendorId = await a.vendor();
    const order = await a.post('/v1/orders', { vendorId, currency: 'NGN', amount: '1000', buyerEmail: 'b@example.com' }).expect(201);
    await b.get(`/v1/orders/${order.body.id}`).expect(404);
    await b.post('/v1/orders', { vendorId, currency: 'NGN', amount: '1000', buyerEmail: 'b@example.com' }).expect(404);
  });

  it('rejects bad input and missing auth', async () => {
    const c = await Client.forNewTenant(t);
    const vendorId = await c.vendor();
    const bad = await c.post('/v1/orders', { vendorId, currency: 'NGN', amount: '10.50', buyerEmail: 'b@example.com' }).expect(400);
    expect(bad.body.error.code).toBe('validation_error');
    await c.post('/v1/orders', { vendorId, currency: 'EUR', amount: '1000', buyerEmail: 'b@example.com' }).expect(400);
    await request(t.app.getHttpServer()).get('/v1/reconciliation').expect(401);
  });

  it('posts balanced manual journals between ext: accounts only', async () => {
    const c = await Client.forNewTenant(t);
    const cash = await c.post('/v1/accounts', { code: 'ext:cash', type: 'asset', currency: 'NGN', allowNegative: true }, null).expect(201);
    const owner = await c.post('/v1/accounts', { code: 'ext:owner', type: 'equity', currency: 'NGN', allowNegative: true }, null).expect(201);
    const lines = [
      { accountId: cash.body.id, amount: '500000' },
      { accountId: owner.body.id, amount: '-500000' },
    ];
    await c.post('/v1/journals', { kind: 'capital_injection', lines }).expect(201);
    const unbalanced = await c.post('/v1/journals', { kind: 'oops', lines: [lines[0], { ...lines[1], amount: '-1' }] }).expect(400);
    expect(unbalanced.body.error.message).toMatch(/does not balance/);
    const statement = await c.get(`/v1/accounts/${cash.body.id}/postings`).expect(200);
    expect(statement.body.data[0]).toMatchObject({ amount: '500000', balanceAfter: '500000', kind: 'capital_injection' });
  });
});

describe('vendor portal read models', () => {
  it('reports activity, earnings, payouts, withdrawals and orders consistently with the ledger', async () => {
    const c = await Client.forNewTenant(t, { commissionBps: 1000 });
    const vendorId = await c.vendor('Portal Vendor');
    const order = await c.paidOrder(vendorId, '1000000');
    await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);
    const r = await c.post(`/v1/orders/${order.id}/refunds`, { amount: '200000' }).expect(201);
    await c.dev(`/paystack/refunds/${r.body.providerRefundId}/processed`);
    await t.jobs.runAllOnce();

    const payouts = await c.get(`/v1/vendors/${vendorId}/payouts`).expect(200);
    expect(payouts.body.data).toHaveLength(1);
    expect(payouts.body.data[0]).toMatchObject({ status: 'pending', amount: '720000', blockedByRefund: false });

    await c.releasePayouts();
    await c.post(`/v1/vendors/${vendorId}/withdrawals`, { currency: 'NGN', amount: '100000' }).expect(201);

    const all = await c.get(`/v1/vendors/${vendorId}/activity`).expect(200);
    expect(all.body.data.map((a: { kind: string }) => a.kind)).toEqual([
      'withdrawal_initiated',
      'payout_released',
      'refund_initiated',
      'order_settled',
    ]);
    const [withdrawal, release, refund, sale] = all.body.data;
    expect(sale).toMatchObject({ net: '900000', pendingDelta: '900000', orderId: order.id });
    expect(refund).toMatchObject({ net: '-180000', pendingDelta: '-180000' });
    expect(release).toMatchObject({ net: '0', pendingDelta: '-720000', availableDelta: '720000' });
    expect(withdrawal).toMatchObject({ net: '-100000', availableDelta: '-100000' });

    const moneyIn = await c.get(`/v1/vendors/${vendorId}/activity?direction=in`).expect(200);
    expect(moneyIn.body.data.map((a: { kind: string }) => a.kind)).toEqual(['order_settled']);

    const page1 = await c.get(`/v1/vendors/${vendorId}/activity?limit=2`).expect(200);
    const page2 = await c.get(`/v1/vendors/${vendorId}/activity?limit=2&cursor=${page1.body.nextCursor}`).expect(200);
    expect([...page1.body.data, ...page2.body.data].map((a: { journalId: string }) => a.journalId)).toEqual(
      all.body.data.map((a: { journalId: string }) => a.journalId),
    );

    const earnings = await c.get(`/v1/vendors/${vendorId}/earnings?currency=NGN&months=3`).expect(200);
    expect(earnings.body.months).toHaveLength(3);
    expect(earnings.body.months[2]).toMatchObject({ orders: 1, gross: '1000000', refunds: '200000', commission: '80000', net: '720000' });

    expect((await c.get(`/v1/vendors/${vendorId}/withdrawals`)).body.data).toHaveLength(1);
    expect((await c.get(`/v1/vendors/${vendorId}/orders`)).body.data[0]).toMatchObject({ id: order.id, status: 'settled' });
    expect((await c.get('/v1/vendors')).body.data.map((v: { name: string }) => v.name)).toEqual(['Portal Vendor']);
  });
});

describe('clocks across instances', () => {
  it('releases payouts by the database clock, not an API server clock that runs fast', async () => {
    const c = await Client.forNewTenant(t);
    const vendorId = await c.vendor('Skewed Clock Ltd');
    const order = await c.paidOrder(vendorId, '1000000');
    await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);

    // This instance's clock is 10 days ahead. The hold is due by its clock, not by the database's.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 10 * 86_400_000 });
    try {
      expect((await t.jobs.runAllOnce()).payoutsReleased).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect(await c.balances(vendorId)).toMatchObject({ pending: '900000', available: '0' });

    // Once the database's own clock passes release_at, it is released.
    await t.db.sql.exec(`UPDATE payout_holds SET release_at = now() - interval '1 second' WHERE order_id = $1`, [order.id]);
    expect((await t.jobs.runAllOnce()).payoutsReleased).toBeGreaterThanOrEqual(1);
    expect(await c.balances(vendorId)).toMatchObject({ pending: '0', available: '900000' });
    await c.expectReconciled();
  });
});

