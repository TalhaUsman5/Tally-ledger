import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AutoPayoutsService, nextRunAt } from '../src/marketplace/auto-payouts.service.js';
import { Client, createTestApp, type TestApp, type UserClient } from './app-helpers.js';

let t: TestApp;
let auto: AutoPayoutsService;

beforeAll(async () => {
  t = await createTestApp();
  auto = t.app.get(AutoPayoutsService);
});
afterAll(async () => {
  await t.close();
});

/** A Lagos day `days` from today, as YYYY-MM-DD (Lagos is UTC+1 all year). */
const lagosDay = (days: number) => new Date(Date.now() + 3_600_000 + days * 86_400_000).toISOString().slice(0, 10);
/** That day at hh:mm Lagos time. */
const lagosAt = (days: number, hhmm: string) => new Date(`${lagosDay(days)}T${hhmm}:00+01:00`);
const isoWeekday = (day: string) => {
  const d = new Date(`${day}T12:00:00Z`).getUTCDay();
  return d === 0 ? 7 : d;
};

/**
 * A level-1 vendor with `amount` available to withdraw (no refund window), and
 * their signed-in user with an authenticator app.
 */
async function vendorWithBalance(amount = '1000000'): Promise<{ c: Client; vendorId: string; u: UserClient }> {
  const c = await Client.forNewTenant(t, {
    commissionBps: 1000,
    payoutHoldSeconds: 0,
  });
  const vendorId = await c.vendor();
  const order = await c.paidOrder(vendorId, amount);
  await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);
  await t.jobs.runAllOnce();
  const u = await c.user(vendorId);
  await u.enrolAuthenticator();
  return { c, vendorId, u };
}

/** PUT /v1/me/payout-schedule with a fresh "auto_payout" step-up token, expecting `status`. */
const turnOn = async (u: UserClient, body: object, status = 200) =>
  u
    .put('/v1/me/payout-schedule', body, {
      'X-Step-Up-Token': await u.stepUp('auto_payout'),
    })
    .expect(status);

const run = (c: Client, now: Date) => auto.runDue({ now, tenantId: c.tenant.id });

describe('automatic payouts', () => {
  it('turning them on takes a code for this purpose; turning them off doesn’t', async () => {
    const { u } = await vendorWithBalance();
    const body = { currency: 'NGN', frequency: 'daily', minAmount: '100000' };

    const noCode = await u.put('/v1/me/payout-schedule', body).expect(403);
    expect(noCode.body.error.code).toBe('step_up_required');
    const wrongPurpose = await u
      .put('/v1/me/payout-schedule', body, {
        'X-Step-Up-Token': await u.stepUp('payout_account'),
      })
      .expect(403);
    expect(wrongPurpose.body.error.code).toBe('step_up_required');

    const on = await turnOn(u, body);
    expect(on.body.schedule).toMatchObject({
      currency: 'NGN',
      frequency: 'daily',
      weekday: null,
      minAmount: '100000',
    });
    expect(on.body.nextRunAt).toMatch(/T08:00:00\.000Z$/); // 09:00 Lagos, never "now": set after 09:00, it starts tomorrow

    const off = await u.delete('/v1/me/payout-schedule').expect(200);
    expect(off.body.schedule).toBeNull();
    const titles = (await u.notifications(['Automatic payouts on', 'Automatic payouts off'])).map((n) => n.title);
    expect(titles).toEqual(expect.arrayContaining(['Automatic payouts on', 'Automatic payouts off']));
  });

  it('pays the available balance at 09:00 Lagos, capped by the level’s limit, once a day', async () => {
    // ₦1m sale, 10% commission: ₦900,000 available. Level 1 allows ₦500,000 per withdrawal.
    const { c, vendorId, u } = await vendorWithBalance('100000000');
    await turnOn(u, {
      currency: 'NGN',
      frequency: 'daily',
      minAmount: '100000',
    });

    expect(await run(c, lagosAt(1, '08:59'))).toBe(0); // not yet
    expect(await run(c, lagosAt(1, '09:30'))).toBe(1);
    expect(await run(c, lagosAt(1, '15:00'))).toBe(0); // already ran today

    const state = (await u.get('/v1/me/payout-schedule').expect(200)).body;
    expect(state.runs).toHaveLength(1);
    expect(state.runs[0]).toMatchObject({
      runOn: lagosDay(1),
      status: 'paid',
      amount: '50000000',
    });

    const w = await c.get(`/v1/withdrawals/${state.runs[0].withdrawalId}`).expect(200);
    expect(w.body).toMatchObject({
      vendorId,
      amount: '50000000',
      status: 'transfer_pending',
    });
    expect(await c.balances(vendorId)).toMatchObject({ available: '40000000' });
    const audit = await t.db.sql.one<{ actor: string }>(`SELECT actor FROM audit_events WHERE target_id = $1 AND action = 'withdrawal.requested'`, [
      w.body.id,
    ]);
    expect(audit.actor).toBe('system:auto_payout');
    await c.expectReconciled();
  });

  it('skips quietly below the minimum, and says why when the vendor can act', async () => {
    const { c, vendorId, u } = await vendorWithBalance('100000'); // ₦900 available
    await turnOn(u, {
      currency: 'NGN',
      frequency: 'daily',
      minAmount: '500000',
    });
    await run(c, lagosAt(1, '09:05'));
    let runs = (await u.get('/v1/me/payout-schedule').expect(200)).body.runs;
    expect(runs[0]).toMatchObject({
      status: 'skipped',
      reason: 'below_minimum',
      amount: null,
    });

    // A bank change puts withdrawals on hold: the next day's run skips, and tells the vendor.
    await u
      .put(
        '/v1/me/payout-schedule',
        { currency: 'NGN', frequency: 'daily', minAmount: '10000' },
        { 'X-Step-Up-Token': await u.stepUp('auto_payout') },
      )
      .expect(200);
    await t.fake.registerAccount('057', '2034567891', 'Ada Foods Ltd');
    await u.setPayoutAccount({
      bankCode: '057',
      accountNumber: '2034567891',
      accountName: 'Ada Foods Ltd',
    });
    await run(c, lagosAt(2, '09:05'));
    runs = (await u.get('/v1/me/payout-schedule').expect(200)).body.runs;
    expect(runs[0]).toMatchObject({
      runOn: lagosDay(2),
      status: 'skipped',
      reason: 'payout_account_on_hold',
    });
    const skipped = (await u.notifications(['Automatic payout skipped'])).filter((n) => n.title === 'Automatic payout skipped');
    expect(skipped).toHaveLength(1); // the below-minimum day said nothing
    expect(skipped[0]!.body).toMatch(/on hold/);
    expect(await c.balances(vendorId)).toMatchObject({ available: '90000' });
  });

  it('turned on after 09:00, the first payout is the next day', async () => {
    const { c, u } = await vendorWithBalance();
    await turnOn(u, {
      currency: 'NGN',
      frequency: 'daily',
      minAmount: '100000',
    });
    // Pretend it was turned on at 10:00 tomorrow: tomorrow's run is skipped, the day after pays.
    await t.db.sql.exec(`UPDATE payout_schedules SET updated_at = $2 WHERE tenant_id = $1`, [c.tenant.id, lagosAt(1, '10:00')]);
    expect(await run(c, lagosAt(1, '11:00'))).toBe(0);
    expect(await run(c, lagosAt(2, '09:01'))).toBe(1);
  });

  it('computes the next run from the schedule, the clock and the last run', () => {
    const at = (iso: string) => new Date(iso);
    const daily = {
      frequency: 'daily' as const,
      weekday: null,
      updatedAt: at('2026-12-01T12:00:00+01:00'),
    };
    // Before 09:00: today. After 09:00 and already run: tomorrow. Run due but the job is late: now.
    expect(nextRunAt(daily, at('2026-12-15T07:00:00+01:00'), '2026-12-14').toISOString()).toBe('2026-12-15T08:00:00.000Z');
    expect(nextRunAt(daily, at('2026-12-15T10:00:00+01:00'), '2026-12-15').toISOString()).toBe('2026-12-16T08:00:00.000Z');
    expect(nextRunAt(daily, at('2026-12-15T09:00:30+01:00'), '2026-12-14').toISOString()).toBe('2026-12-15T08:00:30.000Z');
    // Set at 10:00 today: tomorrow, not now.
    expect(nextRunAt({ ...daily, updatedAt: at('2026-12-15T10:00:00+01:00') }, at('2026-12-15T10:00:05+01:00'), null).toISOString()).toBe(
      '2026-12-16T08:00:00.000Z',
    );
    // Weekly on Friday (5): 15 December 2026 is a Tuesday.
    expect(nextRunAt({ ...daily, frequency: 'weekly', weekday: 5 }, at('2026-12-15T10:00:00+01:00'), null).toISOString()).toBe(
      '2026-12-18T08:00:00.000Z',
    );
    // Lagos midnight is 23:00 UTC: 23:30 UTC on the 15th is already the 16th in Lagos.
    expect(nextRunAt(daily, at('2026-12-15T23:30:00Z'), '2026-12-15').toISOString()).toBe('2026-12-16T08:00:00.000Z');
  });

  it('weekly runs only on its weekday', async () => {
    const { c, u } = await vendorWithBalance();
    const weekday = isoWeekday(lagosDay(3));
    const on = await turnOn(u, {
      currency: 'NGN',
      frequency: 'weekly',
      weekday,
      minAmount: '100000',
    });
    expect(on.body.nextRunAt).toBe(lagosAt(3, '09:00').toISOString());
    expect(await run(c, lagosAt(1, '10:00'))).toBe(0);
    expect(await run(c, lagosAt(2, '10:00'))).toBe(0);
    expect(await run(c, lagosAt(3, '10:00'))).toBe(1);

    const bad = await u.put(
      '/v1/me/payout-schedule',
      { currency: 'NGN', frequency: 'weekly', minAmount: '100000' },
      { 'X-Step-Up-Token': await u.stepUp('auto_payout') },
    );
    expect(bad.status).toBe(400);
  });

  it('a run interrupted after its claim is finished later, paying once', async () => {
    const { c, vendorId, u } = await vendorWithBalance();
    await turnOn(u, {
      currency: 'NGN',
      frequency: 'daily',
      minAmount: '100000',
    });
    // As if a worker claimed today's run and died before paying.
    const day = lagosDay(1);
    await t.db.sql.exec(
      `INSERT INTO payout_runs (tenant_id, vendor_id, run_on, currency, status, created_at) VALUES ($1, $2, $3, 'NGN', 'started', $4)`,
      [c.tenant.id, vendorId, day, lagosAt(1, '09:00')],
    );
    expect(await run(c, lagosAt(1, '09:05'))).toBe(0); // too recent to be abandoned
    expect(await run(c, lagosAt(1, '09:20'))).toBe(1);
    expect(await run(c, lagosAt(1, '09:40'))).toBe(0);
    const runs = (await u.get('/v1/me/payout-schedule').expect(200)).body.runs;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'paid', amount: '900000' });
    const n = await t.db.sql.one<{ n: string }>(`SELECT count(*) AS n FROM withdrawals WHERE vendor_id = $1`, [vendorId]);
    expect(Number(n.n)).toBe(1);
  });

  it('needs level 1 and a payout account to turn on; the marketplace can see it', async () => {
    const c = await Client.forNewTenant(t);
    const res = await c.post('/v1/vendors', { name: 'New Shop' }, null).expect(201);
    const u = await c.user(res.body.id);
    await u.enrolAuthenticator();
    const r = await turnOn(u, { currency: 'NGN', frequency: 'daily', minAmount: '100000' }, 422);
    expect(r.body.error.code).toBe('kyc_required');

    const seen = await c.get(`/v1/vendors/${res.body.id}/payout-schedule`).expect(200);
    expect(seen.body).toEqual({ schedule: null, nextRunAt: null, runs: [] });
  });
});
