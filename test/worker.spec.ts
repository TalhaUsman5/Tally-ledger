import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';
import { type AppConfig, CONFIG, loadConfig } from '../src/config.js';
import { JobsService } from '../src/jobs/jobs.service.js';
import { FakePaystack } from '../src/payments/paystack.fake.js';
import { PAYMENT_PROVIDER } from '../src/payments/provider.js';
import { WorkerModule } from '../src/worker.module.js';

describe('worker process', () => {
  it('boots without the HTTP layer, starts the jobs on request and reports their runs', async () => {
    const config: AppConfig = { ...loadConfig(), jobsEnabled: false, pushMode: 'fake' };
    const moduleRef = await Test.createTestingModule({ imports: [WorkerModule] })
      .overrideProvider(CONFIG)
      .useValue(config)
      .overrideProvider(PAYMENT_PROVIDER)
      .useValue(new FakePaystack())
      .compile();
    const app = await moduleRef.init();
    const jobs = app.get(JobsService);
    try {
      // JOBS_ENABLED=false keeps them off at boot (the API's setting when a worker runs)...
      expect(jobs.status()).toEqual({});
      // ...and the worker starts them explicitly, once, however often it's asked.
      jobs.start();
      jobs.start();
      expect(Object.keys(jobs.status()).sort()).toEqual(['approvals', 'auto-payouts', 'outbox', 'payouts', 'push', 'push-receipts', 'reconcile', 'refunds', 'settlements', 'webhooks', 'withdrawals']);
      await new Promise((r) => setTimeout(r, 1_500));
      const { webhooks, outbox } = jobs.status();
      expect(webhooks?.lastSucceededAt).not.toBeNull();
      expect(outbox?.lastSucceededAt).not.toBeNull();
      expect(webhooks?.lastError).toBeNull();
    } finally {
      await app.close();
    }
  });
});
