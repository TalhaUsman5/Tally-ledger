import { randomInt, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule, configureApp } from '../src/app.module.js';
import { GOOGLE_OIDC, type GoogleOidc } from '../src/auth/google.js';
import { type Alerts, ALERTS } from '../src/common/alerts.js';
import { type AppConfig, CONFIG, loadConfig } from '../src/config.js';
import { Database } from '../src/db/database.js';
import { JobsService } from '../src/jobs/jobs.service.js';
import { FakePaystack } from '../src/payments/paystack.fake.js';
import { PAYMENT_PROVIDER } from '../src/payments/provider.js';
import { FakePushClient, PUSH_CLIENT } from '../src/notifications/push.client.js';
import { createTenant, type TestTenant } from './db-helpers.js';

export interface TestApp {
  app: INestApplication;
  db: Database;
  fake: FakePaystack;
  push: FakePushClient;
  jobs: JobsService;
  close(): Promise<void>;
}

export async function createTestApp(opts: { google?: GoogleOidc; config?: Partial<AppConfig>; alerts?: Pick<Alerts, 'send'> } = {}): Promise<TestApp> {
  const fake = new FakePaystack();
  let builder = Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PAYMENT_PROVIDER)
    .useValue(fake);
  if (opts.google) builder = builder.overrideProvider(GOOGLE_OIDC).useValue(opts.google);
  if (opts.alerts) builder = builder.overrideProvider(ALERTS).useValue(opts.alerts);
  // Trust one proxy hop, as production does behind Render's: Client.user() signs each
  // test user in from its own X-Forwarded-For address, so the suite's many logins
  // don't share one per-IP login limit.
  builder = builder.overrideProvider(CONFIG).useValue({ ...loadConfig(), trustProxy: 1, ...opts.config });
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication({ rawBody: true, logger: ['error'] });
  configureApp(app);
  await app.init();
  return { app, db: app.get(Database), fake, push: app.get(PUSH_CLIENT), jobs: app.get(JobsService), close: () => app.close() };
}

/** A tiny API client bound to one tenant. */
export class Client {
  constructor(
    private readonly t: TestApp,
    readonly tenant: TestTenant,
  ) {}

  static async forNewTenant(t: TestApp, opts?: Parameters<typeof createTenant>[1]): Promise<Client> {
    return new Client(t, await createTenant(t.db.sql, opts));
  }

  get(path: string) {
    return request(this.t.app.getHttpServer()).get(path).set('Authorization', `Bearer ${this.tenant.apiKey}`);
  }

  put(path: string, body: object = {}) {
    return request(this.t.app.getHttpServer()).put(path).set('Authorization', `Bearer ${this.tenant.apiKey}`).send(body);
  }

  post(path: string, body: object = {}, idempotencyKey: string | null = randomUUID()) {
    const req = request(this.t.app.getHttpServer()).post(path).set('Authorization', `Bearer ${this.tenant.apiKey}`);
    if (idempotencyKey) req.set('Idempotency-Key', idempotencyKey);
    return req.send(body);
  }

  dev(path: string, body: object = {}) {
    return request(this.t.app.getHttpServer()).post(`/dev${path}`).send(body);
  }

  async vendor(name = 'Ada Foods'): Promise<string> {
    const res = await this.post('/v1/vendors', { name, paystackRecipientCode: 'RCP_test123' }, null).expect(201);
    return res.body.id;
  }

  /** Creates an order and has the buyer pay it; returns the order body. */
  async paidOrder(vendorId: string, amount = '1000000', currency = 'NGN') {
    const order = await this.post('/v1/orders', { vendorId, currency, amount, buyerEmail: 'buyer@example.com' }).expect(201);
    await this.dev(`/paystack/charges/${order.body.paystackReference}/succeed`).expect(200);
    await this.t.jobs.runAllOnce();
    const paid = await this.get(`/v1/orders/${order.body.id}`).expect(200);
    if (paid.body.status !== 'paid') throw new Error(`order not paid: ${JSON.stringify(paid.body)}`);
    return paid.body;
  }

  async balances(vendorId: string, currency = 'NGN'): Promise<{ available: string; pending: string }> {
    const res = await this.get(`/v1/vendors/${vendorId}/balances`).expect(200);
    return res.body.balances.find((b: { currency: string }) => b.currency === currency) ?? { available: '0', pending: '0' };
  }

  async expectReconciled(): Promise<void> {
    const res = await this.get('/v1/reconciliation').expect(200);
    const broken = res.body.checks.filter((c: { ok: boolean }) => !c.ok);
    if (broken.length) throw new Error(`reconciliation failed: ${JSON.stringify(broken, null, 2)}`);
  }

  /** Creates a login for a vendor (or staff, with vendorId null) and signs in. */
  async user(vendorId: string | null, role: 'vendor' | 'ops' | 'admin' = 'vendor'): Promise<UserClient> {
    const email = `${role}-${randomUUID()}@example.com`;
    await this.post('/v1/users', { email, password: TEST_PASSWORD, role, ...(vendorId ? { vendorId } : {}) }, null).expect(201);
    const ip = `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;
    const res = await request(this.t.app.getHttpServer())
      .post('/v1/auth/login')
      .set('X-Forwarded-For', ip)
      .send({ email, password: TEST_PASSWORD })
      .expect(200);
    return new UserClient(this.t, email, res.body);
  }

  /** Releases payout holds as if `days` had passed. */
  releasePayouts(days = 8) {
    return this.t.jobs.runAllOnce({ now: new Date(Date.now() + days * 86_400_000) });
  }
}

export const TEST_PASSWORD = 'correct horse battery staple';

/** A signed-in person: calls the API with their access token. */
export class UserClient {
  constructor(
    private readonly t: TestApp,
    readonly email: string,
    public tokens: { accessToken: string; refreshToken: string },
  ) {}

  get(path: string) {
    return request(this.t.app.getHttpServer()).get(path).set('Authorization', `Bearer ${this.tokens.accessToken}`);
  }

  post(path: string, body: object = {}, idempotencyKey: string | null = randomUUID()) {
    const req = request(this.t.app.getHttpServer()).post(path).set('Authorization', `Bearer ${this.tokens.accessToken}`);
    if (idempotencyKey) req.set('Idempotency-Key', idempotencyKey);
    return req.send(body);
  }

  put(path: string, body: object = {}) {
    return request(this.t.app.getHttpServer()).put(path).set('Authorization', `Bearer ${this.tokens.accessToken}`).send(body);
  }
}
