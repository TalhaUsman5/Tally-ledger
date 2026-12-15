import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { decode, encode, MemoryFakeStore, PgFakeStore } from '../src/payments/fake-store.js';
import { FakePaystack } from '../src/payments/paystack.fake.js';
import { testDatabase } from './db-helpers.js';

describe('fake store codec', () => {
  it('round-trips bigints and dates, nested', () => {
    const value = { amount: 12_345_678_901_234_567_890n, dueAt: new Date('2026-12-15T09:00:00.000Z'), lines: [{ fees: 0n }], note: null };
    expect(decode(encode(value))).toEqual(value);
  });

  it('hands out copies, so editing a result never edits the store', async () => {
    const store = new MemoryFakeStore();
    await store.put('account', 'a', { accountName: 'ADA' });
    const got = (await store.get<{ accountName: string }>('account', 'a'))!;
    got.accountName = 'EVE';
    expect(await store.get('account', 'a')).toEqual({ accountName: 'ADA' });
  });
});

// The API and the worker each build their own FakePaystack. With the Postgres
// store they must behave as one Paystack: what one process created, the other
// can verify, and updates from both land.
describe('fake Paystack shared through Postgres', () => {
  const db = testDatabase(10);
  afterAll(() => db.close());
  const store = new PgFakeStore(db);
  const api = new FakePaystack(undefined, store);
  const worker = new FakePaystack(undefined, new PgFakeStore(db));

  it('lets one process verify a charge another created and completed', async () => {
    const reference = `shared-${randomUUID()}`;
    await api.initializeCharge({ email: 'x@example.com', amount: 500_000n, currency: 'NGN', reference });
    expect(await worker.verifyCharge(reference)).toMatchObject({ state: 'pending', amount: 500_000n });
    await api.completeCharge(reference);
    expect(await worker.verifyCharge(reference)).toMatchObject({ state: 'succeeded', fees: 7_500n });
  });

  it('refuses a duplicate reference across processes', async () => {
    const reference = `dup-${randomUUID()}`;
    await api.initializeCharge({ email: 'x@example.com', amount: 100n, currency: 'NGN', reference });
    await expect(worker.initializeCharge({ email: 'x@example.com', amount: 100n, currency: 'NGN', reference })).rejects.toThrow('Duplicate Transaction Reference');
  });

  it('applies concurrent changes one at a time', async () => {
    const id = `counter-${randomUUID()}`;
    await store.put('account', id, { n: 0 });
    await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? store : new PgFakeStore(db)).change<{ n: number }>('account', id, (v) => void v.n++)));
    expect(await store.get('account', id)).toEqual({ n: 20 });
  });

  it('never settles a charge twice when two processes settle at once', async () => {
    const tenantId = randomUUID();
    const refs = Array.from({ length: 3 }, () => `settle-${randomUUID()}`);
    for (const reference of refs) {
      await api.initializeCharge({ email: 'x@example.com', amount: 1_000_000n, currency: 'NGN', reference, metadata: { tenantId } });
      await worker.completeCharge(reference);
    }
    const [a, b] = await Promise.all([api.settle('2026-12-15'), worker.settle('2026-12-15')]);
    const ours = [...a, ...b].flatMap((s) => s.lines).filter((l) => refs.includes(l.reference));
    expect(ours.map((l) => l.reference).sort()).toEqual([...refs].sort());
  });
});
