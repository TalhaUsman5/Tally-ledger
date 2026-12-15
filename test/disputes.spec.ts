import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, createTestApp, type TestApp, type UserClient } from './app-helpers.js';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
});

// At 10% commission and 7.5% VAT on it, a ₦10,000 sale pays the vendor ₦8,925.
const RATES = { commissionBps: 1000, vatBps: 750 };

type Order = { id: string; paystackReference: string };

/** The buyer's bank disputes the charge; Paystack's webhook is processed. Returns Paystack's dispute id. */
async function openDispute(c: Client, order: Order, body: { amount?: string; deliveries?: number } = {}): Promise<string> {
  const res = await c.dev(`/paystack/charges/${order.paystackReference}/dispute`, body).expect(200);
  await t.jobs.runAllOnce();
  return res.body.disputeId;
}

async function decide(c: Client, providerDisputeId: string, outcome: 'won' | 'lost') {
  await c.dev(`/paystack/disputes/${providerDisputeId}/${outcome}`).expect(200);
  await t.jobs.runAllOnce();
}

async function disputeFor(staff: UserClient, orderId: string) {
  const res = await staff.get('/v1/ops/disputes').expect(200);
  const d = res.body.data.find((x: { orderId: string }) => x.orderId === orderId);
  if (!d) throw new Error(`no dispute for order ${orderId}`);
  return d;
}

const order = async (c: Client, id: string) => (await c.get(`/v1/orders/${id}`).expect(200)).body;

describe('chargeback on an order not yet fulfilled (money still in escrow)', () => {
  it('sets the money aside, blocks fulfilment and refunds, and gives it all back when won', async () => {
    const c = await Client.forNewTenant(t, RATES);
    const vendorId = await c.vendor();
    const staff = await c.user(null, 'ops');
    const paid = await c.paidOrder(vendorId, '1000000');

    const pid = await openDispute(c, paid);
    const d = await disputeFor(staff, paid.id);
    expect(d).toMatchObject({ status: 'open', stage: 'escrow', amount: '1000000', vendorPart: '0', debt: '0', providerDisputeId: pid });
    expect((await order(c, paid.id)).disputedAmount).toBe('1000000');
    expect((await c.post(`/v1/orders/${paid.id}/fulfil`).expect(409)).body.error.code).toBe('dispute_open');
    expect((await c.post(`/v1/orders/${paid.id}/refunds`, { amount: '1000' }).expect(409)).body.error.code).toBe('dispute_open');
    await c.expectReconciled();

    await decide(c, pid, 'won');
    expect(await disputeFor(staff, paid.id)).toMatchObject({ status: 'won' });
    expect((await order(c, paid.id)).disputedAmount).toBe('0');
    await c.post(`/v1/orders/${paid.id}/fulfil`).expect(200);
    expect((await c.balances(vendorId)).pending).toBe('892500');
    await c.expectReconciled();

    const history = await staff.get(`/v1/ops/disputes/${d.id}/history`).expect(200);
    expect(history.body.data.map((h: { to: string }) => h.to)).toEqual(['open', 'won']);
  });

  it('a lost partial chargeback leaves the rest to settle, and to refund', async () => {
    const c = await Client.forNewTenant(t, RATES);
    const vendorId = await c.vendor();
    const paid = await c.paidOrder(vendorId, '1000000');
    const pid = await openDispute(c, paid, { amount: '400000' });
    await decide(c, pid, 'lost');

    expect((await order(c, paid.id)).disputedAmount).toBe('400000');
    const refused = await c.post(`/v1/orders/${paid.id}/refunds`, { amount: '600001' }).expect(422);
    expect(refused.body.error.details.refundable).toBe('600000');
    await c.post(`/v1/orders/${paid.id}/fulfil`).expect(200);
    // ₦6,000 settles: ₦600 commission, ₦45 VAT, ₦5,355 to the vendor.
    expect((await c.balances(vendorId)).pending).toBe('535500');
    await c.expectReconciled();
  });
});

describe('chargeback after the sale settled', () => {
  it('in the refund window: comes out of the pending share, holds the payout until the bank decides', async () => {
    const c = await Client.forNewTenant(t, RATES);
    const vendorId = await c.vendor();
    const u = await c.user(vendorId);
    const staff = await c.user(null, 'ops');
    const paid = await c.paidOrder(vendorId, '1000000');
    await c.post(`/v1/orders/${paid.id}/fulfil`).expect(200);

    const pid = await openDispute(c, paid, { amount: '400000' });
    const d = await disputeFor(staff, paid.id);
    // Split like a refund: ₦3,570 of the vendor's share, ₦430 of the commission and VAT.
    expect(d).toMatchObject({ stage: 'pending', amount: '400000', vendorPart: '357000', commissionPart: '40000', vatPart: '3000' });
    expect(await c.balances(vendorId)).toMatchObject({ pending: '535500', available: '0' });
    await c.expectReconciled();

    // The refund window ends, but the disputed order's payout waits.
    await c.releasePayouts();
    expect(await c.balances(vendorId)).toMatchObject({ pending: '535500', available: '0' });

    await decide(c, pid, 'won');
    expect(await c.balances(vendorId)).toMatchObject({ pending: '892500', available: '0' });
    await c.releasePayouts();
    expect(await c.balances(vendorId)).toMatchObject({ pending: '0', available: '892500' });
    await c.expectReconciled();

    const titles = (await u.notifications(['Payment disputed', 'Dispute won'])).map((n) => n.title);
    expect(titles).toEqual(expect.arrayContaining(['Payment disputed', 'Dispute won']));
  });

  it('after payout: takes what is available, books the rest as a debt, and the next sales repay it', async () => {
    const c = await Client.forNewTenant(t, { ...RATES, payoutHoldSeconds: 0 });
    const vendorId = await c.vendor();
    const u = await c.user(vendorId);
    const staff = await c.user(null, 'ops');
    const first = await c.paidOrder(vendorId, '1000000');
    await c.post(`/v1/orders/${first.id}/fulfil`).expect(200);
    await t.jobs.runAllOnce();
    await c.post(`/v1/vendors/${vendorId}/withdrawals`, { currency: 'NGN', amount: '500000' }).expect(201);
    expect((await c.balances(vendorId)).available).toBe('392500');

    const pid = await openDispute(c, first);
    expect(await disputeFor(staff, first.id)).toMatchObject({ stage: 'available', vendorPart: '892500', debt: '500000' });
    expect(await c.balances(vendorId)).toMatchObject({ available: '0', owed: '500000' });
    await c.expectReconciled();

    await decide(c, pid, 'lost');
    const lost = (await u.notifications(['Dispute lost'])).find((n) => n.title === 'Dispute lost');
    expect(lost?.body).toContain('₦5,000.00');

    // The next sale pays the debt first.
    const second = await c.paidOrder(vendorId, '1000000');
    await c.post(`/v1/orders/${second.id}/fulfil`).expect(200);
    await t.jobs.runAllOnce();
    expect(await c.balances(vendorId)).toMatchObject({ available: '392500', owed: '0', pending: '0' });
    await c.expectReconciled();
  });

  it('won after payout: the money returns, paying off the debt first', async () => {
    const c = await Client.forNewTenant(t, { ...RATES, payoutHoldSeconds: 0 });
    const vendorId = await c.vendor();
    const paid = await c.paidOrder(vendorId, '1000000');
    await c.post(`/v1/orders/${paid.id}/fulfil`).expect(200);
    await t.jobs.runAllOnce();
    await c.post(`/v1/vendors/${vendorId}/withdrawals`, { currency: 'NGN', amount: '500000' }).expect(201);

    const pid = await openDispute(c, paid);
    expect(await c.balances(vendorId)).toMatchObject({ available: '0', owed: '500000' });
    await decide(c, pid, 'won');
    expect(await c.balances(vendorId)).toMatchObject({ available: '392500', owed: '0' });
    await c.expectReconciled();
  });
});

describe('answering a dispute', () => {
  it('the vendor gives evidence, staff contest with it; only the vendor sees their own dispute', async () => {
    const c = await Client.forNewTenant(t, RATES);
    const vendorId = await c.vendor();
    const otherVendor = await c.vendor('Bola Prints');
    const u = await c.user(vendorId);
    const other = await c.user(otherVendor);
    const staff = await c.user(null, 'ops');
    const paid = await c.paidOrder(vendorId, '1000000');
    const pid = await openDispute(c, paid);

    const mine = await u.get('/v1/me/disputes').expect(200);
    expect(mine.body.data).toHaveLength(1);
    const d = mine.body.data[0];
    expect(d).toMatchObject({ status: 'open', evidence: null, response: null });
    expect(d.dueAt).not.toBeNull();
    expect(d).not.toHaveProperty('providerDisputeId');
    expect((await other.get('/v1/me/disputes').expect(200)).body.data).toHaveLength(0);
    await other.get(`/v1/me/disputes/${d.id}`).expect(404);

    const contestEarly = await staff.post(`/v1/ops/disputes/${d.id}/respond`, { decision: 'contest', message: 'Delivered.' }).expect(409);
    expect(contestEarly.body.error.code).toBe('evidence_required');

    const evidence = {
      customerName: 'Chiamaka Obi',
      customerEmail: 'buyer@example.com',
      serviceDetails: 'Two pairs of Ankara trousers, delivered by GIG Logistics, signed for by the buyer.',
      deliveryAddress: '12 Admiralty Way, Lekki, Lagos',
      deliveryDate: '2026-11-28',
    };
    await u.put(`/v1/me/disputes/${d.id}/evidence`, { ...evidence, serviceDetails: 'short' }).expect(400);
    await other.put(`/v1/me/disputes/${d.id}/evidence`, evidence).expect(404);
    const given = await u.put(`/v1/me/disputes/${d.id}/evidence`, evidence).expect(200);
    expect(given.body.evidence).toEqual(evidence);

    const answered = await staff.post(`/v1/ops/disputes/${d.id}/respond`, { decision: 'contest', message: 'Delivered and signed for.' }).expect(200);
    expect(answered.body).toMatchObject({ status: 'open', response: 'contested', providerStatus: 'awaiting-bank-feedback' });
    expect((await t.fake.dispute(pid))?.evidence).toMatchObject({ customerName: 'Chiamaka Obi' });

    expect((await u.put(`/v1/me/disputes/${d.id}/evidence`, evidence).expect(409)).body.error.code).toBe('dispute_answered');
    await staff.post(`/v1/ops/disputes/${d.id}/respond`, { decision: 'accept', message: 'Changed our mind.' }).expect(409);
    await u.notifications(['Payment disputed', 'Dispute answered']);

    const audit = await staff.get('/v1/ops/audit').expect(200);
    const actions = audit.body.data.map((e: { action: string }) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['dispute.evidence_submitted', 'dispute.contested']));

    await decide(c, pid, 'won');
    expect((await u.get(`/v1/me/disputes/${d.id}`).expect(200)).body.status).toBe('won');
    await c.expectReconciled();
  });

  it('accepting closes it as lost straight away', async () => {
    const c = await Client.forNewTenant(t, RATES);
    const vendorId = await c.vendor();
    const staff = await c.user(null, 'ops');
    const paid = await c.paidOrder(vendorId, '1000000');
    await openDispute(c, paid);
    const d = await disputeFor(staff, paid.id);

    const res = await staff.post(`/v1/ops/disputes/${d.id}/respond`, { decision: 'accept', message: 'Refund the buyer.' }).expect(200);
    expect(res.body).toMatchObject({ status: 'lost', response: 'accepted' });
    expect((await order(c, paid.id)).disputedAmount).toBe('1000000');
    expect((await c.post(`/v1/orders/${paid.id}/fulfil`).expect(409)).body.error.code).toBe('nothing_to_settle');
    await c.expectReconciled();
  });
});

describe('dispute webhooks', () => {
  it('redeliveries set the money aside once', async () => {
    const c = await Client.forNewTenant(t, RATES);
    const vendorId = await c.vendor();
    const staff = await c.user(null, 'ops');
    const paid = await c.paidOrder(vendorId, '1000000');
    await openDispute(c, paid, { deliveries: 3 });
    await t.jobs.runAllOnce();
    expect((await staff.get('/v1/ops/disputes').expect(200)).body.data).toHaveLength(1);
    expect((await order(c, paid.id)).disputedAmount).toBe('1000000');
    await c.expectReconciled();
  });

  it('a dispute about a charge we have no order for goes to a person', async () => {
    const c = await Client.forNewTenant(t, RATES);
    const reference = `ord-stranger-${Date.now()}`;
    await t.fake.initializeCharge({ email: 'x@example.com', amount: 50_000n, currency: 'NGN', reference });
    await t.fake.completeCharge(reference);
    const res = await c.dev(`/paystack/charges/${reference}/dispute`).expect(200);
    await t.jobs.runAllOnce();
    const exception = await t.db.sql.maybeOne(`SELECT tenant_id FROM recon_exceptions WHERE kind = 'dispute_unknown_charge' AND reference = $1`, [
      res.body.disputeId,
    ]);
    expect(exception).toEqual({ tenant_id: null });
  });
});
