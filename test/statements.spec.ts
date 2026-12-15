import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toMajor } from '../src/marketplace/statements.service.js';
import { Client, createTestApp, type TestApp } from './app-helpers.js';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
});

// Statements are in Lagos time (UTC+1, no daylight saving).
const lagos = (offsetDays = 0) => new Date(Date.now() + 3_600_000 + offsetDays * 86_400_000).toISOString().slice(0, 10);

/** A vendor with a sale, a partial refund, a release and a withdrawal. */
async function busyVendor() {
  const c = await Client.forNewTenant(t, { commissionBps: 1000, vatBps: 750 });
  const vendorId = await c.vendor();
  const order = await c.paidOrder(vendorId, '1000000');
  await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);
  const r = await c.post(`/v1/orders/${order.id}/refunds`, { amount: '100000' }).expect(201);
  await c.dev(`/paystack/refunds/${r.body.providerRefundId}/processed`).expect(200);
  await t.jobs.runAllOnce();
  await c.releasePayouts();
  const w = await c.post(`/v1/vendors/${vendorId}/withdrawals`, { currency: 'NGN', amount: '200000' }).expect(201);
  await c.dev(`/paystack/transfers/${w.body.id}/success`).expect(200);
  await t.jobs.runAllOnce();
  return { c, vendorId, orderId: order.id as string };
}

describe('statements', () => {
  it('a month adds up: opening + lines = closing = the live balance', async () => {
    const { c, vendorId, orderId } = await busyVendor();
    const month = lagos().slice(0, 7);
    const s = (await c.get(`/v1/vendors/${vendorId}/statements/${month}`).expect(200)).body;

    expect(s.opening).toEqual({ available: '0', pending: '0', total: '0' });
    const sum = s.lines.reduce((acc: bigint, l: { amount: string }) => acc + BigInt(l.amount), 0n);
    expect(BigInt(s.closing.total)).toBe(sum);
    expect(s.lines.at(-1).balance).toBe(s.closing.total);
    const live = await c.balances(vendorId);
    expect(s.closing).toMatchObject({ available: live.available, pending: live.pending });

    // ₦10,000 sale: ₦1,000 commission + ₦75 VAT; ₦1,000 refunded; ₦2,000 withdrawn.
    const sale = s.lines.find((l: { kind: string }) => l.kind === 'order_settled');
    expect(sale).toMatchObject({ description: 'Sale', reference: orderId, gross: '1000000', commission: '100000', vat: '7500', amount: '892500' });
    expect(s.totals).toMatchObject({ sales: '892500', gross: '1000000', commission: '100000', vat: '7500', refunds: '-89250', withdrawals: '-200000' });
    expect(s.closing.total).toBe(String(892500 - 89250 - 200000));
  });

  it('a later period opens where the earlier one closed', async () => {
    const { c, vendorId } = await busyVendor();
    const tomorrow = lagos(1);
    const csv = await c.get(`/v1/vendors/${vendorId}/exports/transactions?from=${tomorrow}&to=${tomorrow}`).expect(200);
    const live = await c.balances(vendorId);
    const total = toMajor(BigInt(live.available) + BigInt(live.pending), 2);
    const rows = csv.text.trim().split('\r\n');
    expect(rows).toHaveLength(3); // header, opening, closing: nothing happened tomorrow yet
    expect(rows[1]).toBe(`,opening_balance,Opening balance,,NGN,,,,,${total}`);
    expect(rows[2]).toBe(`,closing_balance,Closing balance,,NGN,,,,,${total}`);
  });

  it('exports a CSV a spreadsheet can add up', async () => {
    const { c, vendorId } = await busyVendor();
    const res = await c.get(`/v1/vendors/${vendorId}/exports/transactions?from=${lagos(-1)}&to=${lagos()}`).expect(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="ada-foods-NGN-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}\.csv"$/);
    const rows = res.text.trim().split('\r\n').map((r: string) => r.split(','));
    expect(rows[0]).toEqual(['Date (Lagos)', 'Type', 'Description', 'Reference', 'Currency', 'Sale amount', 'Commission', 'VAT', 'Amount', 'Balance']);
    const lines = rows.slice(2, -1);
    const sum = lines.reduce((acc: number, r: string[]) => acc + Math.round(Number(r[8]) * 100), 0);
    expect(Math.round(Number(rows.at(-1)![9]) * 100)).toBe(sum);
    expect(lines.find((r: string[]) => r[1] === 'order_settled')!.slice(5, 9)).toEqual(['10000.00', '1000.00', '75.00', '8925.00']);
  });

  it('vendors read their own through /v1/me; bad periods are refused', async () => {
    const { c, vendorId } = await busyVendor();
    const u = await c.user(vendorId);
    const month = lagos().slice(0, 7);
    const mine = await u.get(`/v1/me/statements/${month}`).expect(200);
    expect(mine.body.vendor.id).toBe(vendorId);
    await u.get(`/v1/me/exports/transactions?from=${lagos()}&to=${lagos()}`).expect(200);

    expect((await u.get('/v1/me/statements/2026-13').expect(400)).body.error.code).toBe('validation_error');
    await u.get(`/v1/me/statements/${Number(month.slice(0, 4)) + 1}-01`).expect(400);
    await u.get(`/v1/me/exports/transactions?from=2024-01-01&to=2025-06-01`).expect(400);
    await u.get(`/v1/me/exports/transactions?from=${lagos()}&to=${lagos(-1)}`).expect(400);
    await u.get(`/v1/me/exports/transactions`).expect(400);
  });
});
