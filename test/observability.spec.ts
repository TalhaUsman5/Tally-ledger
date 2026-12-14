import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Alert } from '../src/common/alerts.js';
import { runWithContext } from '../src/common/context.js';
import { AppLogger } from '../src/common/logger.js';
import { createTestApp, type TestApp } from './app-helpers.js';
import { createTenant, fund, funding, makeAccount, wallet } from './db-helpers.js';

function captureStdout(fn: () => void): string[] {
  const lines: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  const errWrite = process.stderr.write.bind(process.stderr);
  const grab = (chunk: string | Uint8Array) => {
    lines.push(...String(chunk).split('\n').filter(Boolean));
    return true;
  };
  process.stdout.write = grab as typeof process.stdout.write;
  process.stderr.write = grab as typeof process.stderr.write;
  try {
    fn();
  } finally {
    process.stdout.write = write;
    process.stderr.write = errWrite;
  }
  return lines;
}

describe('structured logs', () => {
  const logger = new AppLogger({ format: 'json', level: 'info' });

  it('writes one JSON object per line with the request or job it was written under', () => {
    const lines = captureStdout(() => {
      runWithContext({ requestId: 'req-1' }, () => logger.log('paid', 'Orders'));
      runWithContext({ job: 'payouts', runId: 'run-1' }, () => logger.log({ msg: 'released', count: 3, amount: 1500n }, 'Jobs'));
      logger.debug('hidden at info level', 'Jobs');
    });
    expect(lines.map((l) => JSON.parse(l))).toEqual([
      expect.objectContaining({ level: 'info', context: 'Orders', msg: 'paid', requestId: 'req-1' }),
      expect.objectContaining({ level: 'info', context: 'Jobs', msg: 'released', job: 'payouts', runId: 'run-1', count: 3, amount: '1500' }),
    ]);
  });

  it("keeps Nest's (message, stack, context) error shape", () => {
    const [line] = captureStdout(() => logger.error('boom', 'Error: boom\n    at x', 'Exceptions'));
    expect(JSON.parse(line!)).toMatchObject({ level: 'error', context: 'Exceptions', msg: 'boom', stack: 'Error: boom\n    at x' });
  });
});

describe('request ids and the reconciliation alert', () => {
  let t: TestApp;
  const sent: Alert[] = [];

  beforeAll(async () => {
    t = await createTestApp({ alerts: { send: async (a) => void sent.push(a) } });
  });
  afterAll(async () => {
    await t.close();
  });

  it('echoes a sane X-Request-Id and mints one otherwise', async () => {
    const server = t.app.getHttpServer();
    const mine = await request(server).get('/health').set('X-Request-Id', 'web-7f3a.1');
    expect(mine.headers['x-request-id']).toBe('web-7f3a.1');
    const minted = await request(server).get('/health');
    expect(minted.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    const injected = await request(server).get('/health').set('X-Request-Id', 'x\tlevel=error');
    expect(injected.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('alerts once when a tenant stops reconciling, and once when it recovers', async () => {
    const tenant = await createTenant(t.db.sql);
    const from = await makeAccount(t.db, tenant.id, funding());
    const to = await makeAccount(t.db, tenant.id, wallet('ada'));
    await fund(t.db, tenant.id, from, to, 5_000n);
    const only = { tenantIds: [tenant.id] };

    expect(await t.jobs.reconcile(only)).toEqual({ checked: 1, failing: [] });
    expect(sent).toEqual([]);

    // Someone "fixes" a balance by hand: the cache no longer matches its postings.
    await t.db.sql.exec(`UPDATE account_balances SET balance = balance + 1 WHERE account_id = $1`, [to.id]);
    expect(await t.jobs.reconcile(only)).toEqual({ checked: 1, failing: [tenant.id] });
    await t.jobs.reconcile(only); // still broken: logged, not paged again
    expect(sent).toEqual([expect.objectContaining({ name: 'reconciliation_failed', severity: 'critical', details: expect.objectContaining({ tenantId: tenant.id }) })]);
    expect(sent[0]!.summary).toContain('balance_cache');

    await t.db.sql.exec(`UPDATE account_balances SET balance = balance - 1 WHERE account_id = $1`, [to.id]);
    expect(await t.jobs.reconcile(only)).toEqual({ checked: 1, failing: [] });
    expect(sent.map((a) => a.severity)).toEqual(['critical', 'resolved']);
  });
});
