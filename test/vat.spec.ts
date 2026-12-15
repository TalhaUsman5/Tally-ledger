import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, createTestApp, type TestApp } from './app-helpers.js';

// VAT on top of the commission (DESIGN §27): at 10% commission and 7.5% VAT a
// ₦10,000 sale pays the vendor ₦10,000 − ₦1,000 − ₦75 = ₦8,925.
let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
});

const vatTenant = () => Client.forNewTenant(t, { commissionBps: 1000, vatBps: 750 });

async function hold(orderId: string) {
  return t.db.sql.one<{ vat_amount: bigint; vat_refunded: bigint; commission_amount: bigint; vendor_amount: bigint }>(
    `SELECT vat_amount, vat_refunded, commission_amount, vendor_amount FROM payout_holds WHERE order_id = $1`,
    [orderId],
  );
}

describe('VAT on the commission', () => {
  it('settles a sale three ways and shows the split', async () => {
    const c = await vatTenant();
    const vendorId = await c.vendor();
    const order = await c.paidOrder(vendorId, '1000000');
    expect(order.vatBps).toBe(750);
    await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);

    expect(await c.balances(vendorId)).toMatchObject({ pending: '892500' });
    expect(await hold(order.id)).toMatchObject({ commission_amount: 100000n, vat_amount: 7500n, vendor_amount: 892500n });

    const activity = await c.get(`/v1/vendors/${vendorId}/activity`).expect(200);
    const sale = activity.body.data.find((a: { kind: string }) => a.kind === 'order_settled');
    expect(sale.breakdown).toEqual({ gross: '1000000', commission: '100000', vat: '7500', net: '892500' });
    const payouts = await c.get(`/v1/vendors/${vendorId}/payouts`).expect(200);
    expect(payouts.body.data[0]).toMatchObject({ amount: '892500', commission: '100000', vat: '7500' });

    await c.expectReconciled();
  });

  it('a partial refund gives back VAT in proportion; a full refund gives it all back', async () => {
    const c = await vatTenant();
    const vendorId = await c.vendor();
    const order = await c.paidOrder(vendorId, '1000000');
    await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);

    // ₦3,000 back: 89.25% from the vendor, the rest from commission and VAT (75 : 1000).
    const r1 = await c.post(`/v1/orders/${order.id}/refunds`, { amount: '300000' }).expect(201);
    expect(r1.body).toMatchObject({ vendorPart: '267750', feePart: '32250', vatPart: '2250' });
    await c.dev(`/paystack/refunds/${r1.body.providerRefundId}/processed`).expect(200);

    // The rest, in two awkward slices.
    for (const amount of ['333333', '366667']) {
      const r = await c.post(`/v1/orders/${order.id}/refunds`, { amount }).expect(201);
      await c.dev(`/paystack/refunds/${r.body.providerRefundId}/processed`).expect(200);
    }
    await t.jobs.runAllOnce();
    expect(await c.balances(vendorId)).toMatchObject({ pending: '0' });
    expect(await hold(order.id)).toMatchObject({ vat_refunded: 7500n });
    await c.expectReconciled();
  });

  it('a failed refund puts the VAT back on the hold', async () => {
    const c = await vatTenant();
    const vendorId = await c.vendor();
    const order = await c.paidOrder(vendorId, '1000000');
    await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);
    const r = await c.post(`/v1/orders/${order.id}/refunds`, { amount: '500000' }).expect(201);
    expect(BigInt(r.body.vatPart)).toBeGreaterThan(0n);
    expect(await hold(order.id)).toMatchObject({ vat_refunded: BigInt(r.body.vatPart) });

    await c.dev(`/paystack/refunds/${r.body.providerRefundId}/failed`).expect(200);
    await t.jobs.runAllOnce();
    expect((await c.get(`/v1/refunds/${r.body.id}`)).body.status).toBe('failed');
    expect(await c.balances(vendorId)).toMatchObject({ pending: '892500' });
    expect(await hold(order.id)).toMatchObject({ vat_refunded: 0n });
    await c.expectReconciled();
  });

  it('keeps the rate in force when the order was placed', async () => {
    const c = await vatTenant();
    const vendorId = await c.vendor();
    const order = await c.paidOrder(vendorId, '1000000');
    await t.db.sql.exec(`UPDATE tenants SET vat_bps = 0 WHERE id = $1`, [c.tenant.id]);
    await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);
    expect(await hold(order.id)).toMatchObject({ vat_amount: 7500n });
    await c.expectReconciled();
  });

  it('reports commission, VAT and Paystack fees to ops from the ledger', async () => {
    const c = await vatTenant();
    const vendorId = await c.vendor();
    const order = await c.paidOrder(vendorId, '1000000');
    await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);
    const ops = await c.user(null, 'ops');

    const report = await ops.get('/v1/ops/fees?months=1').expect(200);
    expect(report.body.months).toHaveLength(1);
    expect(report.body.months[0]).toMatchObject({
      orders: 1,
      sales: '1000000',
      refunds: '0',
      commission: '100000',
      vat: '7500',
      paystackFees: '15000',
      netRevenue: '85000',
    });
    // Vendors don't see the marketplace's books.
    const vendor = await c.user(vendorId);
    await vendor.get('/v1/ops/fees').expect(403);
  });
});
