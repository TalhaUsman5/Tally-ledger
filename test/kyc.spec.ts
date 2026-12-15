import { DatabaseError } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { namesMatch } from '../src/marketplace/kyc.service.js';
import { Client, createTestApp, type TestApp } from './app-helpers.js';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
});

/** A vendor with ₦10,000 available and a vendor login. Level 0 unless the marketplace says otherwise. */
async function vendorWithFunds(c: Client, kycTier?: 0 | 1 | 2) {
  const v = await c.post('/v1/vendors', { name: 'Bisi Crafts', ...(kycTier === undefined ? {} : { kycTier }) }, null).expect(201);
  const vendorId: string = v.body.id;
  const order = await c.paidOrder(vendorId, '1000000');
  await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);
  await c.releasePayouts();
  return { vendorId, me: await c.user(vendorId) };
}

/** A checked bank account, set by the marketplace's backend (no step-up for an API key). */
async function checkedAccount(c: Client, vendorId: string, name = 'ADAEZE OKAFOR') {
  await t.fake.registerAccount('058', '0123456789', name);
  await c.put(`/v1/vendors/${vendorId}/payout-account`, { bankCode: '058', accountNumber: '0123456789', accountName: name }).expect(200);
}

const withdraw = (c: Client, vendorId: string, amount: string) => c.post(`/v1/vendors/${vendorId}/withdrawals`, { currency: 'NGN', amount });

describe('verification levels', () => {
  it('a new vendor can sell but not withdraw until their BVN matches their bank account', async () => {
    const c = await Client.forNewTenant(t, { commissionBps: 0 });
    const { vendorId, me } = await vendorWithFunds(c);

    const limits = (await me.get('/v1/me/limits').expect(200)).body;
    expect(limits).toMatchObject({ kycTier: 0, tierName: 'Not verified', identityChecksAvailable: true, lastCheck: null });
    expect(limits.currencies.find((x: { currency: string }) => x.currency === 'NGN')).toMatchObject({ availableNow: '0' });

    // The BVN is matched against a bank account the bank has named.
    const noAccount = await me.post('/v1/me/kyc/bvn', { bvn: '22211112222' }, null).expect(422);
    expect(noAccount.body.error.code).toBe('checked_bank_account_required');
    await checkedAccount(c, vendorId, 'OKAFOR ADAEZE NGOZI');
    const refused = await me.post('/v1/me/withdrawals', { currency: 'NGN', amount: '100000' }).expect(422);
    expect(refused.body.error.code).toBe('kyc_required');

    t.identity.register('22233334444', { firstName: 'Chidi', lastName: 'Okafor' });
    const someoneElse = await me.post('/v1/me/kyc/bvn', { bvn: '22233334444' }, null).expect(422);
    expect(someoneElse.body.error.code).toBe('bvn_name_mismatch');

    // Order and middle names don't matter; first and last do.
    t.identity.register('22211112222', { firstName: 'Adaeze', lastName: 'Okafor' });
    const ok = await me.post('/v1/me/kyc/bvn', { bvn: '22211112222' }, null).expect(200);
    expect(ok.body).toEqual({ kycTier: 1, tierName: 'Identity verified' });
    await me.post('/v1/me/withdrawals', { currency: 'NGN', amount: '100000' }).expect(201);

    // Every try is on record, but never the whole BVN.
    const checks = await t.db.sql.many(`SELECT * FROM kyc_checks WHERE vendor_id = $1 ORDER BY created_at`, [vendorId]);
    expect(checks.map((r) => (r as { outcome: string }).outcome)).toEqual(['name_mismatch', 'verified']);
    expect(checks.map((r) => (r as { id_last4: string }).id_last4)).toEqual(['4444', '2222']);
    const audit = await t.db.sql.many(`SELECT details::text AS d FROM audit_events WHERE tenant_id = $1`, [c.tenant.id]);
    for (const text of [JSON.stringify(checks), ...audit.map((r) => (r as { d: string }).d)]) {
      expect(text).not.toContain('22211112222');
      expect(text).not.toContain('22233334444');
    }

    // Three tries a day.
    expect((await me.post('/v1/me/kyc/bvn', { bvn: '22211112222' }, null).expect(429)).body.error.code).toBe('rate_limited');

    const feed = (await me.notifications(['Verification level 1'])).map((n) => n.title);
    expect(feed).toContain('Verification level 1');
  });

  it('staff change a level only with a second person; the marketplace backend sets it directly', async () => {
    const c = await Client.forNewTenant(t, { commissionBps: 0 });
    const { vendorId, me } = await vendorWithFunds(c, 1);
    await checkedAccount(c, vendorId);
    const [ops1, ops2] = [await c.user(null, 'ops'), await c.user(null, 'ops')];

    const asked = await ops1.post('/v1/ops/kyc-changes', { vendorId, tier: 2, memo: 'CAC RC1234567 checked against the registry' }).expect(201);
    expect(asked.body).toMatchObject({ kind: 'kyc_tier_change', status: 'pending', vendorId, adjustment: null, kycChange: { vendorId, tier: 2 } });
    expect((await me.get('/v1/me/limits').expect(200)).body.kycTier).toBe(1); // nothing yet
    expect((await ops1.post(`/v1/ops/approvals/${asked.body.id}/approve`, {}, null).expect(403)).body.error.code).toBe('four_eyes');
    const approved = await ops2.post(`/v1/ops/approvals/${asked.body.id}/approve`, { note: 'Seen the certificate' }, null).expect(200);
    expect(approved.body).toMatchObject({ status: 'approved', journalId: null });
    expect((await me.get('/v1/me/limits').expect(200)).body).toMatchObject({ kycTier: 2, tierName: 'Business verified' });
    expect((await ops1.post('/v1/ops/kyc-changes', { vendorId, tier: 2, memo: 'Again, by mistake' }).expect(409)).body.error.code).toBe(
      'kyc_tier_unchanged',
    );

    // Vendors can't ask for themselves, and only the marketplace's backend sets a level outright.
    await me.post('/v1/ops/kyc-changes', { vendorId, tier: 2, memo: 'Please upgrade me' }).expect(403);
    await me.put(`/v1/vendors/${vendorId}/kyc`, { tier: 2, reason: 'I say so' }).expect(403);
    const lowered = await c.put(`/v1/vendors/${vendorId}/kyc`, { tier: 0, reason: 'Account under review' }).expect(200);
    expect(lowered.body).toEqual({ kycTier: 0, tierName: 'Not verified' });
    expect((await withdraw(c, vendorId, '100000').expect(422)).body.error.code).toBe('kyc_required');

    const actions = (await ops1.get('/v1/ops/audit').expect(200)).body.data.filter((e: { action: string }) => e.action === 'kyc.tier_changed');
    expect(actions.map((e: { actor: string; details: { from: number; to: number } }) => [e.actor, e.details.from, e.details.to])).toEqual([
      ['service', 2, 0],
      [expect.stringMatching(/^user:/), 1, 2],
    ]);
    const feed = (await me.notifications(['Verification level 2', 'Verification level lowered to 0'])).map((n) => n.title);
    expect(feed).toEqual(expect.arrayContaining(['Verification level 2', 'Verification level lowered to 0']));

    // A vendor the marketplace verified itself can start higher.
    const vetted = await c.post('/v1/vendors', { name: 'Vetted Ltd', kycTier: 2 }, null).expect(201);
    expect(vetted.body.kycTier).toBe(2);
  });
});

describe('withdrawal limits', () => {
  /** This marketplace's level 1 naira limits: ₦3,000 a withdrawal, ₦5,000 a day, ₦8,000 in 30 days. */
  async function smallLimits(c: Client) {
    await c.put('/v1/kyc/limits', { tier: 1, currency: 'NGN', perWithdrawal: '300000', daily: '500000', monthly: '800000' }).expect(200);
  }

  it('per withdrawal, per 24 hours and per 30 days, and failed withdrawals give the room back', async () => {
    const c = await Client.forNewTenant(t, { commissionBps: 0 });
    await smallLimits(c);
    const { vendorId, me } = await vendorWithFunds(c, 1);
    await checkedAccount(c, vendorId);

    const big = await withdraw(c, vendorId, '300001').expect(422);
    expect(big.body.error).toMatchObject({ code: 'withdrawal_limit_exceeded', details: { limit: 'per_withdrawal', max: '300000', tier: 1 } });
    await withdraw(c, vendorId, '300000').expect(201);
    const day = await withdraw(c, vendorId, '250000').expect(422);
    expect(day.body.error.details).toMatchObject({ limit: 'daily', max: '500000', remaining: '200000' });

    // A withdrawal the bank refuses gave the money back, so it doesn't count.
    t.fake.injectFault('initiateTransfer', 'reject');
    expect((await withdraw(c, vendorId, '200000').expect(201)).body.status).toBe('failed');
    await withdraw(c, vendorId, '200000').expect(201);

    const ngn = (await me.get('/v1/me/limits').expect(200)).body.currencies.find((x: { currency: string }) => x.currency === 'NGN');
    expect(ngn).toMatchObject({ perWithdrawal: '300000', daily: '500000', monthly: '800000', usedToday: '500000', usedThisMonth: '500000', availableNow: '0' });

    // Two days on, the 24-hour room is back but the 30-day limit still counts them.
    await t.db.sql.exec(`UPDATE withdrawals SET created_at = created_at - interval '2 days' WHERE vendor_id = $1`, [vendorId]);
    const month = await withdraw(c, vendorId, '300001').expect(422);
    expect(month.body.error.details.limit).toBe('per_withdrawal');
    expect((await withdraw(c, vendorId, '300000').expect(201)).body.amount).toBe('300000');
    const over = await withdraw(c, vendorId, '100000').expect(422);
    expect(over.body.error.details).toMatchObject({ limit: 'monthly', remaining: '0' });
    await c.expectReconciled();
  });

  it('holds when two withdrawals race for the same room, and in the database itself', async () => {
    const c = await Client.forNewTenant(t, { commissionBps: 0 });
    await smallLimits(c);
    const { vendorId } = await vendorWithFunds(c, 1);
    await checkedAccount(c, vendorId);

    // ₦3,000 + ₦3,000 against ₦5,000 a day: exactly one gets through.
    const results = await Promise.all([withdraw(c, vendorId, '300000'), withdraw(c, vendorId, '300000')]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 422]);

    // Writing the row directly, past the app's own check, still fails.
    const account = await t.db.sql.one<{ id: string; recipient_code: string }>(
      `SELECT id, recipient_code FROM payout_accounts WHERE vendor_id = $1 AND status = 'active'`,
      [vendorId],
    );
    const insert = async (amount: number) => {
      try {
        await t.db.sql.exec(
          `INSERT INTO withdrawals (id, tenant_id, vendor_id, idempotency_key, currency, amount, recipient_code, payout_account_id, status, hold_journal_id)
           SELECT gen_random_uuid(), $1, $2, gen_random_uuid()::text, 'NGN', $3, $4, $5, 'funds_held', id FROM journal_entries WHERE tenant_id = $1 LIMIT 1`,
          [c.tenant.id, vendorId, amount, account.recipient_code, account.id],
        );
      } catch (err) {
        return (err as DatabaseError).constraint;
      }
      return 'inserted';
    };
    expect(await insert(250000)).toBe('withdrawal_limit_exceeded');
    await t.db.sql.exec(`UPDATE vendors SET kyc_tier = 0 WHERE id = $1`, [vendorId]);
    expect(await insert(1)).toBe('kyc_required');
  });

  it("a marketplace's own limits stay ordered, and level 2 is never below level 1", async () => {
    const c = await Client.forNewTenant(t);
    await smallLimits(c);
    const listed = (await c.get('/v1/kyc/limits').expect(200)).body.data;
    expect(listed.find((l: { tier: number; currency: string }) => l.tier === 1 && l.currency === 'NGN')).toMatchObject({ perWithdrawal: '300000', custom: true });
    expect(listed.find((l: { tier: number; currency: string }) => l.tier === 2 && l.currency === 'NGN')).toMatchObject({ perWithdrawal: '1000000000', custom: false });

    await c.put('/v1/kyc/limits', { tier: 1, currency: 'NGN', perWithdrawal: '600000', daily: '500000', monthly: '800000' }).expect(400);
    await c.put('/v1/kyc/limits', { tier: 2, currency: 'NGN', perWithdrawal: '100000', daily: '500000', monthly: '800000' }).expect(400);
    // Another marketplace still has the defaults.
    const other = await Client.forNewTenant(t);
    expect((await other.get('/v1/kyc/limits').expect(200)).body.data.every((l: { custom: boolean }) => !l.custom)).toBe(true);
  });

  it('matches names the way registries and banks write them', () => {
    expect(namesMatch({ firstName: 'Adaeze', lastName: 'Okafor' }, 'OKAFOR ADAEZE NGOZI')).toBe(true);
    expect(namesMatch({ firstName: "Ada-Obi", lastName: "O'Brien" }, 'ADA OBI O BRIEN')).toBe(true);
    expect(namesMatch({ firstName: 'Adaeze', lastName: 'Okafor' }, 'ADAEZE OKAFOR-NWOSU')).toBe(true);
    expect(namesMatch({ firstName: 'Adaeze', lastName: 'Okafor' }, 'ADAEZE OKONKWO')).toBe(false);
  });
});
