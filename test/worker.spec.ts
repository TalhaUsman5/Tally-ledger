import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';
import { type AppConfig, CONFIG, loadConfig } from '../src/config.js';
import { drain, JobsService } from '../src/jobs/jobs.service.js';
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

describe('drain', () => {
  it('takes batches while they come back full, so a backlog clears in one run', async () => {
    let waiting = 103;
    const batches: number[] = [];
    const take = async () => {
      const n = Math.min(25, waiting);
      waiting -= n;
      batches.push(n);
      return n;
    };
    expect(await drain(take, 25)).toBe(103);
    expect(batches).toEqual([25, 25, 25, 25, 3]);
  });

  it('stops at the time budget and leaves the rest for the next run', async () => {
    let calls = 0;
    const full = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 20));
      return 25;
    };
    const total = await drain(full, 25, 50);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(calls).toBeLessThan(10);
    expect(total).toBe(calls * 25);
  });
});
