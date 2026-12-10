import { randomBytes, randomUUID } from 'node:crypto';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GoogleOidc } from '../src/auth/google.js';
import { RateLimiter } from '../src/auth/rate-limiter.js';
import { ReconService } from '../src/recon/recon.service.js';
import { Client, createTestApp, type TestApp, TEST_PASSWORD } from './app-helpers.js';

const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const REDIRECT = 'http://localhost:3001/auth/google/callback';

interface GoogleAccount {
  sub: string;
  email: string;
  email_verified?: boolean;
  name?: string;
  given_name?: string;
}

/**
 * Stands in for Google: issues one-time codes, and answers the token endpoint
 * with an RS256 ID token signed by a key the verifier trusts. Everything the
 * real verifier checks (signature, issuer, audience, expiry, nonce) is real.
 */
class FakeGoogle {
  private readonly codes = new Map<string, { account: GoogleAccount; verifier: string; nonce: string; tamper?: { nonce?: string; aud?: string } }>();
  oidc!: GoogleOidc;
  private key!: CryptoKey;

  async init(): Promise<this> {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    this.key = privateKey;
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256' };
    this.oidc = new GoogleOidc({
      clientId: CLIENT_ID,
      clientSecret: 'test-secret',
      keys: createLocalJWKSet({ keys: [jwk] }),
      fetch: (async (_url: string, init: RequestInit) => this.token(new URLSearchParams(init.body as URLSearchParams))) as typeof fetch,
    });
    return this;
  }

  /** What the browser would carry back from Google's consent screen. */
  signIn(account: GoogleAccount, opts: { tamper?: { nonce?: string; aud?: string } } = {}) {
    const code = randomBytes(16).toString('hex');
    const verifier = randomBytes(32).toString('base64url');
    const nonce = randomBytes(16).toString('base64url');
    this.codes.set(code, { account, verifier, nonce, tamper: opts.tamper });
    return { code, codeVerifier: verifier, redirectUri: REDIRECT, nonce };
  }

  private async token(form: URLSearchParams): Promise<Response> {
    const entry = this.codes.get(form.get('code') ?? '');
    this.codes.delete(form.get('code') ?? ''); // codes work once
    if (!entry || form.get('code_verifier') !== entry.verifier || form.get('client_id') !== CLIENT_ID) {
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    const { account, nonce, tamper } = entry;
    const idToken = await new SignJWT({
      email: account.email,
      email_verified: account.email_verified ?? true,
      name: account.name,
      given_name: account.given_name,
      nonce: tamper?.nonce ?? nonce,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
      .setIssuer('https://accounts.google.com')
      .setAudience(tamper?.aud ?? CLIENT_ID)
      .setSubject(account.sub)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(this.key);
    return Response.json({ id_token: idToken, access_token: 'unused' });
  }
}

const account = (name = 'Ada'): GoogleAccount => ({
  sub: `g-${randomUUID()}`,
  email: `${name.toLowerCase()}-${randomUUID().slice(0, 8)}@gmail.com`,
  name: `${name} Lovelace`,
  given_name: name,
});

describe('Sign in with Google', () => {
  let t: TestApp;
  let google: FakeGoogle;
  let sandboxTenant: Client;
  const http = () => request(t.app.getHttpServer());

  beforeAll(async () => {
    google = await new FakeGoogle().init();
    t = await createTestApp({ google: google.oidc });
    // Only this tenant takes sandbox sign-ups (ORDER BY created_at picks the oldest flagged one).
    await t.db.sql.exec(`UPDATE tenants SET sandbox_signups = false WHERE sandbox_signups`);
    sandboxTenant = await Client.forNewTenant(t);
    await t.db.sql.exec(`UPDATE tenants SET sandbox_signups = true WHERE id = $1`, [sandboxTenant.tenant.id]);
  });
  afterAll(async () => {
    await t.db.sql.exec(`UPDATE tenants SET sandbox_signups = false WHERE id = $1`, [sandboxTenant.tenant.id]);
    await t.close();
  });
  // Sandbox creation is limited per IP per day; tests all come from 127.0.0.1.
  beforeEach(async () => {
    const redis = t.app.get(RateLimiter).redis;
    const keys = await redis.keys('rl:sandbox:ip:*').catch(() => [] as string[]);
    if (keys.length) await redis.del(...keys);
  });

  it('opens a sandbox store with sample history for an unknown Google account', async () => {
    const res = await http().post('/v1/auth/google').send(google.signIn(account('Ada'))).expect(200);
    expect(res.body.sandboxCreated).toBe(true);
    expect(res.body.accessToken).toBeTypeOf('string');

    const me = await http().get('/v1/me').set('Authorization', `Bearer ${res.body.accessToken}`).expect(200);
    expect(me.body).toMatchObject({ name: 'Ada’s Store', sandbox: true, role: 'vendor' });
    const balances = await http().get('/v1/me/balances').set('Authorization', `Bearer ${res.body.accessToken}`).expect(200);
    expect(balances.body.balances.length).toBeGreaterThan(0);

    const recon = await new ReconService(t.db).run(sandboxTenant.tenant.id);
    expect(recon.checks.filter((c) => !c.ok)).toEqual([]);
  });

  it('signs the same Google account back into the same store', async () => {
    const a = account('Bayo');
    const first = await http().post('/v1/auth/google').send(google.signIn(a)).expect(200);
    const again = await http().post('/v1/auth/google').send(google.signIn(a)).expect(200);
    expect(again.body.sandboxCreated).toBe(false);
    const [m1, m2] = await Promise.all(
      [first, again].map((r) => http().get('/v1/me').set('Authorization', `Bearer ${r.body.accessToken}`).expect(200)),
    );
    expect(m2!.body.id).toBe(m1!.body.id);
  });

  it('links an invited user by Google-verified email instead of creating a store', async () => {
    const c = await Client.forNewTenant(t);
    const invited = await c.user(await c.vendor('Invited Foods'));
    const a = { ...account(), email: invited.email };
    const res = await http().post('/v1/auth/google').send(google.signIn(a)).expect(200);
    expect(res.body.sandboxCreated).toBe(false);
    const me = await http().get('/v1/me').set('Authorization', `Bearer ${res.body.accessToken}`).expect(200);
    expect(me.body).toMatchObject({ name: 'Invited Foods', sandbox: false });
    // The password still works too.
    await http().post('/v1/auth/login').send({ email: invited.email, password: TEST_PASSWORD }).expect(200);
    // A different Google account claiming the same email can't take it over.
    const other = await http().post('/v1/auth/google').send(google.signIn({ ...account(), email: invited.email })).expect(409);
    expect(other.body.error.code).toBe('google_account_mismatch');
  });

  it('never links or creates anything for an unverified Google email', async () => {
    const c = await Client.forNewTenant(t);
    const invited = await c.user(await c.vendor());
    const res = await http()
      .post('/v1/auth/google')
      .send(google.signIn({ ...account(), email: invited.email, email_verified: false }))
      .expect(403);
    expect(res.body.error.code).toBe('google_email_unverified');
    const links = await t.db.sql.one<{ n: string }>(`SELECT count(*) AS n FROM user_identities WHERE email = $1`, [invited.email]);
    expect(Number(links.n)).toBe(0);
  });

  it('rejects a wrong nonce, a wrong audience, and a replayed code', async () => {
    const badNonce = await http().post('/v1/auth/google').send(google.signIn(account(), { tamper: { nonce: 'someone-elses' } })).expect(401);
    expect(badNonce.body.error.code).toBe('google_token_invalid');
    const badAud = await http().post('/v1/auth/google').send(google.signIn(account(), { tamper: { aud: 'another-app' } })).expect(401);
    expect(badAud.body.error.code).toBe('google_token_invalid');

    const attempt = google.signIn(account());
    await http().post('/v1/auth/google').send(attempt).expect(200);
    const replay = await http().post('/v1/auth/google').send(attempt).expect(401);
    expect(replay.body.error.code).toBe('google_code_invalid');
  });

  it('refuses unknown accounts when the marketplace has no sandbox sign-ups', async () => {
    await t.db.sql.exec(`UPDATE tenants SET sandbox_signups = false WHERE id = $1`, [sandboxTenant.tenant.id]);
    try {
      const a = account();
      const res = await http().post('/v1/auth/google').send(google.signIn(a)).expect(403);
      expect(res.body.error.code).toBe('no_store');
      const users = await t.db.sql.one<{ n: string }>(`SELECT count(*) AS n FROM users WHERE email = $1`, [a.email]);
      expect(Number(users.n)).toBe(0);
    } finally {
      await t.db.sql.exec(`UPDATE tenants SET sandbox_signups = true WHERE id = $1`, [sandboxTenant.tenant.id]);
    }
  });

  it('stops creating sandbox stores at the cap', async () => {
    const { n } = await t.db.sql.one<{ n: string }>(`SELECT count(*) AS n FROM vendors WHERE tenant_id = $1 AND sandbox`, [
      sandboxTenant.tenant.id,
    ]);
    const capped = await createTestApp({ google: google.oidc, config: { sandboxStoreLimit: Number(n) } });
    try {
      const res = await request(capped.app.getHttpServer()).post('/v1/auth/google').send(google.signIn(account())).expect(403);
      expect(res.body.error.code).toBe('sandbox_full');
    } finally {
      await capped.close();
    }
  });

  it('parallel first sign-ins of one Google account create exactly one store', async () => {
    const a = account('Chidi');
    const results = await Promise.all(Array.from({ length: 4 }, () => http().post('/v1/auth/google').send(google.signIn(a))));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(results.filter((r) => r.body.sandboxCreated)).toHaveLength(1);
    const stores = await t.db.sql.one<{ n: string }>(
      `SELECT count(DISTINCT u.vendor_id) AS n FROM user_identities i JOIN users u ON u.id = i.user_id WHERE i.subject = $1`,
      [a.sub],
    );
    expect(Number(stores.n)).toBe(1);
  });

  it('a Google-only user has no password to sign in with', async () => {
    const a = account();
    await http().post('/v1/auth/google').send(google.signIn(a)).expect(200);
    const res = await http().post('/v1/auth/login').send({ email: a.email, password: 'anything-at-all' }).expect(401);
    expect(res.body.error.code).toBe('invalid_credentials');
  });
});
