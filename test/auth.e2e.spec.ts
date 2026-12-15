import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, createTestApp, TEST_PASSWORD, type TestApp, type UserClient } from './app-helpers.js';
import { sha256 } from '../src/common/hash.js';

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp();
});
afterAll(() => t.close());

const http = () => request(t.app.getHttpServer());

/** A vendor with `amount` released to their available balance. */
async function fundedVendor(c: Client, name: string, amount = '1000000') {
  const vendorId = await c.vendor(name);
  const order = await c.paidOrder(vendorId, amount);
  await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);
  await c.releasePayouts();
  return vendorId;
}

describe('sign-in and tokens', () => {
  it('logs in, reads its own data, and rejects bad credentials without saying which part was wrong', async () => {
    const c = await Client.forNewTenant(t);
    const vendorId = await c.vendor('Sign-in Foods');
    const me = await c.user(vendorId);

    const profile = await me.get('/v1/me').expect(200);
    expect(profile.body).toMatchObject({ id: vendorId, name: 'Sign-in Foods', role: 'vendor' });

    const wrong = await http().post('/v1/auth/login').send({ email: me.email, password: 'nope' }).expect(401);
    const unknown = await http().post('/v1/auth/login').send({ email: `nobody-${randomUUID()}@example.com`, password: 'nope' }).expect(401);
    expect(wrong.body.error.code).toBe('invalid_credentials');
    expect(unknown.body.error).toEqual(wrong.body.error);
  });

  it('rotates refresh tokens and revokes the whole sign-in when a used one comes back', async () => {
    const c = await Client.forNewTenant(t);
    const me = await c.user(await c.vendor());
    const first = me.tokens.refreshToken;

    const rotated = await http().post('/v1/auth/refresh').send({ refreshToken: first }).expect(200);
    expect(rotated.body.refreshToken).not.toBe(first);

    // Someone replays the old token after the race window (stolen, or a buggy client): both die.
    await t.db.sql.exec(`UPDATE refresh_tokens SET revoked_at = now() - interval '1 minute' WHERE token_hash = $1`, [sha256(first)]);
    const reuse = await http().post('/v1/auth/refresh').send({ refreshToken: first }).expect(401);
    expect(reuse.body.error.code).toBe('refresh_token_reused');
    await http().post('/v1/auth/refresh').send({ refreshToken: rotated.body.refreshToken }).expect(401);
  });

  it('parallel refreshes with the same token all succeed (rotation race), without ending the sign-in', async () => {
    const c = await Client.forNewTenant(t);
    const me = await c.user(await c.vendor());
    const results = await Promise.all(
      Array.from({ length: 5 }, () => http().post('/v1/auth/refresh').send({ refreshToken: me.tokens.refreshToken })),
    );
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    const fresh = new Set(results.map((r) => r.body.refreshToken));
    expect(fresh.size).toBe(5);
    for (const r of results) {
      await http().get('/v1/me').set('Authorization', `Bearer ${r.body.accessToken}`).expect(200);
    }
    await http().post('/v1/auth/refresh').send({ refreshToken: results[4]!.body.refreshToken }).expect(200);
  });

  it('logout ends the sign-in', async () => {
    const c = await Client.forNewTenant(t);
    const me = await c.user(await c.vendor());
    await http().post('/v1/auth/logout').send({ refreshToken: me.tokens.refreshToken }).expect(204);
    await http().post('/v1/auth/refresh').send({ refreshToken: me.tokens.refreshToken }).expect(401);
  });

  it('a disabled account is locked out on its next request, not when its token expires', async () => {
    const c = await Client.forNewTenant(t);
    const me = await c.user(await c.vendor());
    await me.get('/v1/me').expect(200);
    await t.db.sql.exec(`UPDATE users SET disabled_at = now() WHERE email = $1`, [me.email]);
    await me.get('/v1/me').expect(401);
  });

  it('rejects tampered and foreign tokens', async () => {
    const c = await Client.forNewTenant(t);
    const me = await c.user(await c.vendor());
    const [h, p, s] = me.tokens.accessToken.split('.');
    const claims = JSON.parse(Buffer.from(p!, 'base64url').toString());
    const forged = Buffer.from(JSON.stringify({ ...claims, role: 'admin' })).toString('base64url');
    await http().get('/v1/ops/vendors').set('Authorization', `Bearer ${h}.${forged}.${s}`).expect(401);
    await http().get('/v1/me').set('Authorization', 'Bearer a.b.c').expect(401);
  });

  it('rate limits failed logins per email, then blocks even the right password', async () => {
    const c = await Client.forNewTenant(t);
    const me = await c.user(await c.vendor());
    // The sign-in inside c.user() succeeded, which reset this email's counter.
    for (let i = 0; i < 5; i++) await http().post('/v1/auth/login').send({ email: me.email, password: 'wrong' }).expect(401);
    const limited = await http().post('/v1/auth/login').send({ email: me.email, password: TEST_PASSWORD }).expect(429);
    expect(limited.body.error.code).toBe('rate_limited');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });
});

describe('roles and scoping (RBAC)', () => {
  it('keeps each caller to its own surface', async () => {
    const c = await Client.forNewTenant(t);
    const vendor = await c.user(await c.vendor());
    const ops = await c.user(null, 'ops');

    // Vendor: only /v1/me.
    await vendor.get('/v1/vendors').expect(403);
    await vendor.get('/v1/ops/reconciliation').expect(403);
    await vendor.post('/v1/users', { email: 'x@example.com', password: TEST_PASSWORD, role: 'admin' }, null).expect(403);

    // Ops: read-only staff views, no wallet.
    await ops.get('/v1/ops/reconciliation').expect(200);
    await ops.get('/v1/ops/withdrawals/attention').expect(200);
    await ops.get('/v1/me').expect(403);
    await ops.get('/v1/vendors').expect(403);

    // The marketplace backend (API key) is not a vendor.
    await c.get('/v1/me').expect(403);
  });

  it('cannot reach another tenant or another vendor', async () => {
    const a = await Client.forNewTenant(t);
    const b = await Client.forNewTenant(t);
    const vendorA = await fundedVendor(a, 'A Foods');
    const vendorB = await fundedVendor(b, 'B Foods');
    const userA = await a.user(vendorA);

    const mine = await userA.get('/v1/me/balances').expect(200);
    expect(mine.body.vendorId).toBe(vendorA);
    // A user can never name a vendor: there is no vendor id in /v1/me paths.
    await userA.get(`/v1/vendors/${vendorB}/balances`).expect(403);
    // Creating a login for a vendor of another tenant fails.
    await a.post('/v1/users', { email: `x-${randomUUID()}@example.com`, password: TEST_PASSWORD, role: 'vendor', vendorId: vendorB }, null).expect(404);
  });
});

describe('vendor money movement through the app', () => {
  it('scopes Idempotency-Keys to the user: two vendors picking the same key both get paid', async () => {
    const c = await Client.forNewTenant(t);
    const one = await c.user(await fundedVendor(c, 'One'));
    const two = await c.user(await fundedVendor(c, 'Two'));
    const key = randomUUID();
    const body = { currency: 'NGN', amount: '100000' };

    const a = await one.post('/v1/me/withdrawals', body, key).expect(201);
    const b = await two.post('/v1/me/withdrawals', body, key).expect(201);
    expect(b.headers['idempotent-replayed']).toBeUndefined();
    expect(b.body.id).not.toBe(a.body.id);

    // And a genuine retry by the same user is a replay.
    const again = await one.post('/v1/me/withdrawals', body, key).expect(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body.id).toBe(a.body.id);
    await c.expectReconciled();
  });

  it('limits withdrawals to 10 an hour, and never stores a 429 as the answer for a key', async () => {
    const c = await Client.forNewTenant(t);
    const me = await c.user(await fundedVendor(c, 'Busy Seller'));
    for (let i = 0; i < 10; i++) await me.post('/v1/me/withdrawals', { currency: 'NGN', amount: '1000' }).expect(201);
    const key = randomUUID();
    await me.post('/v1/me/withdrawals', { currency: 'NGN', amount: '1000' }, key).expect(429);
    const stored = await t.db.sql.maybeOne(`SELECT 1 FROM idempotency_requests WHERE key LIKE $1`, [`%:${key}`]);
    expect(stored).toBeNull(); // a later retry with this key will really run
  });
});

describe('notifications', () => {
  it('turns ledger events into one notification per vendor user, pushes it, and survives a replayed relay', async () => {
    const c = await Client.forNewTenant(t);
    const vendorId = await c.vendor('Notify Me');
    const me = await c.user(vendorId);
    await me.post('/v1/me/devices', { token: 'ExponentPushToken[phone-1]', platform: 'ios' }, null).expect(204);
    await me.post('/v1/me/devices', { token: 'ExponentPushToken[old-phone-gone]', platform: 'android' }, null).expect(204);
    const sentBefore = t.push.sent.length;

    const order = await c.paidOrder(vendorId, '2880000');
    await c.post(`/v1/orders/${order.id}/fulfil`).expect(200);
    await me.notifications(['order_settled']);

    const feed = await me.get('/v1/me/notifications').expect(200);
    expect(feed.body.unread).toBe(1);
    expect(feed.body.data[0]).toMatchObject({ kind: 'order_settled', title: 'New sale', read: false });
    expect(feed.body.data[0].body).toContain('₦25,920.00'); // 28,800 less 10% commission

    const pushes = t.push.sent.slice(sentBefore);
    expect(pushes.map((p) => p.to).sort()).toEqual(['ExponentPushToken[old-phone-gone]', 'ExponentPushToken[phone-1]']);
    // Expo said the old phone uninstalled the app: it is never used again.
    const gone = await t.db.sql.one<{ disabled_at: Date | null }>(`SELECT disabled_at FROM push_tokens WHERE token = $1`, ['ExponentPushToken[old-phone-gone]']);
    expect(gone.disabled_at).not.toBeNull();

    // Replaying the relay (at-least-once delivery) adds nothing.
    await t.db.sql.exec(`UPDATE outbox SET published_at = NULL WHERE tenant_id = $1`, [c.tenant.id]);
    await t.jobs.runAllOnce();
    expect((await me.get('/v1/me/notifications').expect(200)).body.data).toHaveLength(1);

    await me.post('/v1/me/notifications/read', {}, null).expect(200);
    expect((await me.get('/v1/me/notifications').expect(200)).body.unread).toBe(0);
  });

  it('notifies about releases and returned withdrawals, not about what the vendor just did', async () => {
    const c = await Client.forNewTenant(t);
    const vendorId = await fundedVendor(c, 'Lifecycle');
    const me = await c.user(vendorId); // created after the sale: sees only later events
    const w = await me.post('/v1/me/withdrawals', { currency: 'NGN', amount: '50000' }).expect(201);
    await t.jobs.runAllOnce();
    await c.dev(`/paystack/transfers/${w.body.id}/failed`).expect(200);
    await me.notifications(['withdrawal_failed']);

    const feed = await me.get('/v1/me/notifications').expect(200);
    const kinds = feed.body.data.map((n: { kind: string }) => n.kind);
    expect(kinds).toContain('withdrawal_failed');
    expect(kinds).not.toContain('withdrawal_initiated');
  });

  it('rejects anything that is not an Expo push token', async () => {
    const c = await Client.forNewTenant(t);
    const me = await c.user(await c.vendor());
    await me.post('/v1/me/devices', { token: 'https://evil.example/hook', platform: 'ios' }, null).expect(400);
  });
});

describe('health', () => {
  it('reports readiness of Postgres and Redis', async () => {
    const res = await http().get('/health/ready').expect(200);
    expect(res.body).toEqual({ status: 'ok', postgres: true, redis: true });
    await http().get('/health/live').expect(200);
  });
});
