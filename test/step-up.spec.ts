import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256 } from '../src/common/hash.js';
import { base32Decode, base32Encode, hotp, matchTotp, SecretBox, timeStep, totp } from '../src/auth/totp.js';
import { Client, createTestApp, type TestApp, UserClient } from './app-helpers.js';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
});

describe('one-time codes (RFC 4226 / 6238)', () => {
  const rfcSecret = Buffer.from('12345678901234567890');

  it('matches the RFC test vectors', () => {
    // RFC 4226 appendix D (HOTP, 6 digits).
    expect([0, 1, 2, 3, 9].map((c) => hotp(rfcSecret, c))).toEqual(['755224', '287082', '359152', '969429', '520489']);
    // RFC 6238 appendix B (TOTP, SHA-1, 8 digits, 30 s).
    const at = (seconds: number) => hotp(rfcSecret, timeStep(seconds * 1000), 8);
    expect([59, 1111111109, 1111111111, 1234567890, 2000000000, 20000000000].map(at)).toEqual([
      '94287082',
      '07081804',
      '14050471',
      '89005924',
      '69279037',
      '65353130',
    ]);
  });

  it('accepts a code one step either side of now and nothing further', () => {
    const now = Date.UTC(2026, 11, 15, 12, 0, 10);
    const step = timeStep(now);
    expect(matchTotp(rfcSecret, totp(rfcSecret, now), now)).toBe(step);
    expect(matchTotp(rfcSecret, totp(rfcSecret, now - 30_000), now)).toBe(step - 1);
    expect(matchTotp(rfcSecret, totp(rfcSecret, now + 30_000), now)).toBe(step + 1);
    expect(matchTotp(rfcSecret, totp(rfcSecret, now - 60_000), now)).toBeNull();
    expect(matchTotp(rfcSecret, 'abcdef', now)).toBeNull();
  });

  it('round-trips base32 and seals secrets to their owner', () => {
    const bytes = Buffer.from('any secret bytes at all');
    expect(base32Decode(base32Encode(bytes))).toEqual(bytes);
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI'); // RFC 4648 §10

    const box = SecretBox.derive('a-long-test-secret-0123456789abcdef', 'test');
    const sealed = box.seal(bytes, 'user-a');
    expect(box.open(sealed, 'user-a')).toEqual(bytes);
    expect(() => box.open(sealed, 'user-b')).toThrow(); // moved to another row: won't open
    expect(sealed.includes(bytes)).toBe(false);
  });
});

/** A vendor login with ₦0 and a bank account the fake bank knows. */
async function vendor(c: Client) {
  const v = await c.post('/v1/vendors', { name: 'Kemi Prints' }, null).expect(201);
  t.fake.registerAccount('057', '2034567891', 'KEMI ADEYEMI');
  return { vendorId: v.body.id as string, me: await c.user(v.body.id) };
}
const ACCOUNT = { bankCode: '057', accountNumber: '2034567891', accountName: 'Kemi Adeyemi' };

describe('step-up before a bank change', () => {
  it('needs an authenticator app, then a fresh code, not just a session', async () => {
    const c = await Client.forNewTenant(t);
    const { vendorId, me } = await vendor(c);

    const noApp = await me.put('/v1/me/payout-account', ACCOUNT).expect(403);
    expect(noApp.body.error.code).toBe('step_up_enrolment_required');

    await me.enrolAuthenticator();
    const noCode = await me.put('/v1/me/payout-account', ACCOUNT).expect(403);
    expect(noCode.body.error).toMatchObject({ code: 'step_up_required', details: { purpose: 'payout_account' } });
    await me.put('/v1/me/payout-account', ACCOUNT, { 'X-Step-Up-Token': 'made-up' }).expect(403);

    // A token is for the purpose it was asked for.
    const wrongPurpose = await me.stepUp('manage_security');
    await me.put('/v1/me/payout-account', ACCOUNT, { 'X-Step-Up-Token': wrongPurpose }).expect(403);

    // ...and for the person who asked for it.
    const colleague = await c.user(vendorId);
    const theirs = await colleague.stepUp();
    await me.put('/v1/me/payout-account', ACCOUNT, { 'X-Step-Up-Token': theirs }).expect(403);
    expect((await me.get('/v1/me/payout-account').expect(200)).body.payoutAccount).toBeNull();

    // A change that fails doesn't spend the token; one that succeeds does.
    const token = await me.stepUp();
    await me.put('/v1/me/payout-account', { ...ACCOUNT, accountName: 'Someone Else' }, { 'X-Step-Up-Token': token }).expect(409);
    await me.put('/v1/me/payout-account', ACCOUNT, { 'X-Step-Up-Token': token }).expect(200);
    const again = await me.put('/v1/me/payout-account', ACCOUNT, { 'X-Step-Up-Token': token }).expect(403);
    expect(again.body.error.code).toBe('step_up_required');

    // Five minutes, then it's gone.
    const late = await me.stepUp();
    await t.db.sql.exec(`UPDATE step_up_grants SET expires_at = now() - interval '1 second' WHERE token_hash = $1`, [sha256(late)]);
    await me.put('/v1/me/payout-account', ACCOUNT, { 'X-Step-Up-Token': late }).expect(403);

    // The marketplace's own backend (API key) isn't a person and isn't asked.
    await c.put(`/v1/vendors/${vendorId}/payout-account`, ACCOUNT).expect(200);

    const ops = await c.user(null, 'ops');
    const audit = (await ops.get('/v1/ops/audit').expect(200)).body.data;
    expect(audit).toContainEqual(expect.objectContaining({ action: 'security.step_up', details: expect.objectContaining({ purpose: 'payout_account', method: 'totp' }) }));
  });

  it('takes each code once, and only five wrong ones in 15 minutes', async () => {
    const c = await Client.forNewTenant(t);
    const { me } = await vendor(c);
    const setup = await me.post('/v1/security/authenticator', {}, null).expect(201);
    const secret = base32Decode(setup.body.secret);
    const code = totp(secret);
    await me.post('/v1/security/authenticator/confirm', { code }, null).expect(200);

    // The code that confirmed set-up is spent, even though it's still on screen.
    const replay = await me.post('/v1/security/step-up', { purpose: 'payout_account', code }, null).expect(422);
    expect(replay.body.error.code).toBe('invalid_code');
    // The next one the app will show is fine (clocks drift), once.
    const next = totp(secret, Date.now() + 30_000);
    await me.post('/v1/security/step-up', { purpose: 'payout_account', code: next }, null).expect(200);
    await me.post('/v1/security/step-up', { purpose: 'payout_account', code: next }, null).expect(422);

    for (let i = 0; i < 4; i++) {
      const wrong = String((Number(totp(secret)) + 1 + i) % 1_000_000).padStart(6, '0');
      await me.post('/v1/security/step-up', { purpose: 'payout_account', code: wrong }, null).expect(422);
    }
    // Five failures since the last success (a replay, four wrong): now even a right code waits.
    me.authenticator = secret;
    const limited = await me.post('/v1/security/step-up', { purpose: 'payout_account', code: await me.freshCode() }, null).expect(429);
    expect(limited.body.error.code).toBe('rate_limited');
  });
});

describe('setting up an authenticator app', () => {
  it('needs a recent sign-in, keeps the secret sealed, and allows one app at a time', async () => {
    const c = await Client.forNewTenant(t);
    const { me } = await vendor(c);
    expect((await me.get('/v1/security').expect(200)).body).toEqual({ authenticator: null, recoveryCodesLeft: 0 });

    // A session that's been refreshed for an hour (or a copied refresh token) can't add a phone.
    const stale = await signedInAnHourAgo(me);
    const refused = await stale.post('/v1/security/authenticator', {}, null).expect(403);
    expect(refused.body.error.code).toBe('recent_sign_in_required');

    const first = await me.post('/v1/security/authenticator', {}, null).expect(201);
    expect(first.body.otpauthUri).toMatch(/^otpauth:\/\/totp\/Tally:.+\?secret=[A-Z2-7]+&issuer=Tally&algorithm=SHA1&digits=6&period=30$/);
    // Starting again replaces the unconfirmed one.
    const second = await me.post('/v1/security/authenticator', {}, null).expect(201);
    const secret = base32Decode(second.body.secret);
    await me.post('/v1/security/authenticator/confirm', { code: totp(base32Decode(first.body.secret)) }, null).expect(422);
    const done = await me.post('/v1/security/authenticator/confirm', { code: totp(secret) }, null).expect(200);
    expect(done.body.recoveryCodes).toHaveLength(10);
    expect(done.body.recoveryCodes[0]).toMatch(/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    expect(done.body.state).toMatchObject({ recoveryCodesLeft: 10, authenticator: { enrolledAt: expect.any(String) } });

    const exists = await me.post('/v1/security/authenticator', {}, null).expect(409);
    expect(exists.body.error.code).toBe('authenticator_exists');

    const stored = await t.db.sql.many<{ secret_sealed: Buffer }>(
      `SELECT secret_sealed FROM user_authenticators WHERE user_id = (SELECT id FROM users WHERE email = $1)`,
      [me.email],
    );
    for (const row of stored) expect(row.secret_sealed.includes(secret)).toBe(false);

    // Staff can protect their logins the same way.
    const ops = await c.user(null, 'ops');
    await ops.enrolAuthenticator();
    expect((await ops.get('/v1/security').expect(200)).body.recoveryCodesLeft).toBe(10);
  });

  it('recovery codes stand in for the app once each, and the person is told', async () => {
    const c = await Client.forNewTenant(t);
    const { me } = await vendor(c);
    const { recoveryCodes } = await me.enrolAuthenticator();

    // Typed loosely (lower case, no dash) is fine.
    const loose = recoveryCodes[0]!.toLowerCase().replace('-', ' ');
    const used = await me.post('/v1/security/step-up', { purpose: 'payout_account', code: loose }, null).expect(200);
    expect(used.body.method).toBe('recovery_code');
    await me.post('/v1/security/step-up', { purpose: 'payout_account', code: recoveryCodes[0] }, null).expect(422);
    expect((await me.get('/v1/security').expect(200)).body.recoveryCodesLeft).toBe(9);

    await t.jobs.runAllOnce();
    const feed = (await me.get('/v1/me/notifications').expect(200)).body.data.map((n: { title: string }) => n.title);
    expect(feed).toEqual(expect.arrayContaining(['Authenticator app set up', 'Recovery code used']));

    // New recovery codes need a code, and void the old ones.
    await me.post('/v1/security/recovery-codes', {}, null).expect(403);
    const replaced = await me.post('/v1/security/recovery-codes', {}, null, { 'X-Step-Up-Token': await me.stepUp('manage_security') }).expect(200);
    expect(replaced.body.state.recoveryCodesLeft).toBe(10);
    await me.post('/v1/security/step-up', { purpose: 'payout_account', code: recoveryCodes[1] }, null).expect(422);

    // Removing the app needs a code from it, and takes its recovery codes with it.
    await me.delete('/v1/security/authenticator').expect(403);
    const removed = await me.delete('/v1/security/authenticator', { 'X-Step-Up-Token': await me.stepUp('manage_security') }).expect(200);
    expect(removed.body).toEqual({ authenticator: null, recoveryCodesLeft: 0 });
    const after = await me.post('/v1/security/step-up', { purpose: 'payout_account', code: replaced.body.recoveryCodes[0] }, null).expect(403);
    expect(after.body.error.code).toBe('step_up_enrolment_required');

    await t.jobs.runAllOnce();
    const titles = (await me.get('/v1/me/notifications').expect(200)).body.data.map((n: { title: string }) => n.title);
    expect(titles).toContain('Authenticator app removed');
    const ops = await c.user(null, 'ops');
    const actions = (await ops.get('/v1/ops/audit').expect(200)).body.data.map((e: { action: string }) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining(['security.authenticator_added', 'security.recovery_codes_replaced', 'security.authenticator_removed']),
    );
  });
});

/** The same login, as if signed in an hour ago and kept alive by refreshes since. */
async function signedInAnHourAgo(me: UserClient): Promise<UserClient> {
  await t.db.sql.exec(
    `UPDATE refresh_tokens SET authenticated_at = now() - interval '1 hour'
     WHERE user_id = (SELECT id FROM users WHERE email = $1)`,
    [me.email],
  );
  const res = await request(t.app.getHttpServer()).post('/v1/auth/refresh').send({ refreshToken: me.tokens.refreshToken }).expect(200);
  return new UserClient(t, me.email, res.body);
}
