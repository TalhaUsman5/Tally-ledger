// Withdrawals racing for one balance. Setup gives a fresh vendor a known
// available balance; then many requests at once try to withdraw a fixed slice
// of it, more than it can cover, and 1 in 5 is sent twice at the same moment
// with the same Idempotency-Key. Passing means: exactly as many withdrawals as
// the balance covers, never one too many (no overdraft, no lost update), one
// withdrawal per key, the leftover below one slice, and books that balance.
//
//   npm run load -- withdrawals.js         (SLICES=40 VUS=50 by default)
import http from 'k6/http';
import { check, fail } from 'k6';
import { Counter } from 'k6/metrics';
import { api, BASE, createVendor, dev, must, reconcile, waitUntilPaid } from './lib.js';

const SLICES = Number(__ENV.SLICES || 40); // withdrawals the balance covers
const ATTEMPTS = SLICES * 2; // requests that try
const VUS = Number(__ENV.VUS || 50);
if (SLICES > 50) throw new Error('SLICES must be at most 50: the withdrawals list the check reads has 50 rows');

const accepted = new Counter('withdrawals_accepted');
const refused = new Counter('withdrawals_refused');
const duplicates = new Counter('duplicate_pairs_one_withdrawal');

export const options = {
  scenarios: {
    race: { executor: 'shared-iterations', vus: VUS, iterations: ATTEMPTS, maxDuration: '2m' },
  },
  thresholds: {
    'http_req_failed{kind:api}': ['rate<0.01'],
    // Every request takes the same balance row lock (ADR 0003), so they queue:
    // the last of 50 simultaneous ones waits for the 49 before it. The Paystack
    // transfer call happens after the commit, outside the lock.
    'http_req_duration{name:POST /v1/vendors/:id/withdrawals}': ['p(95)<2500'],
    checks: ['rate==1'],
  },
  tags: { kind: 'api' },
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
};

const available = (vendorId) =>
  BigInt(must(api('GET', `/v1/vendors/${vendorId}/balances`, undefined, { name: 'GET /v1/vendors/:id/balances' }), 200, 'balances').balances.find((b) => b.currency === 'NGN')?.available ?? '0');

export function setup() {
  // One ₦200,000 sale, delivered, and the 7-day refund window skipped.
  const vendor = createVendor('Race vendor');
  const order = must(api('POST', '/v1/orders', { vendorId: vendor.id, currency: 'NGN', amount: '20000000', buyerEmail: 'buyer@example.com' }), 201, 'order');
  dev(`/paystack/charges/${order.paystackReference}/succeed`);
  waitUntilPaid(order.id);
  must(api('POST', `/v1/orders/${order.id}/fulfil`), 200, 'fulfil');
  dev('/jobs/run', { now: new Date(Date.now() + 8 * 86_400_000).toISOString() });

  const start = available(vendor.id);
  const slice = start / BigInt(SLICES);
  if (slice === 0n) fail('no available balance to withdraw');
  return { vendorId: vendor.id, start: start.toString(), slice: slice.toString() };
}

export default function ({ vendorId, slice }) {
  const path = `/v1/vendors/${vendorId}/withdrawals`;
  const body = { currency: 'NGN', amount: slice };
  const name = 'POST /v1/vendors/:id/withdrawals';

  if (Math.random() < 0.2) {
    // The same request twice at once, as a client retrying on a timeout would.
    const key = crypto.randomUUID();
    const params = {
      headers: { 'content-type': 'application/json', authorization: `Bearer ${__ENV.API_KEY || 'sk_dev_marketplace_demo'}`, 'idempotency-key': key },
      tags: { name },
      responseCallback: http.expectedStatuses({ min: 200, max: 299 }, 409, 422),
    };
    const [a, b] = http.batch([
      ['POST', `${BASE}${path}`, JSON.stringify(body), params],
      ['POST', `${BASE}${path}`, JSON.stringify(body), params],
    ]);
    const made = [a, b].filter((r) => r.status === 201);
    const ids = new Set(made.map((r) => r.json('id')));
    // One creates; the other is a replay of it (201, same id), still running (409), or both were refused (422).
    const ok = check([a, b], {
      'a duplicate pair makes at most one withdrawal': () => ids.size <= 1,
      'a duplicate pair gets only 201, 409 or 422': (rs) => rs.every((r) => [201, 409, 422].includes(r.status)),
    });
    if (ok) duplicates.add(1);
    ids.size === 1 ? accepted.add(1) : refused.add(1);
    return;
  }

  const res = api('POST', path, body, { name });
  check(res, { 'a withdrawal is accepted or refused for funds': (r) => r.status === 201 || (r.status === 422 && r.json('error.code') === 'insufficient_funds') });
  res.status === 201 ? accepted.add(1) : refused.add(1);
}

export function teardown({ vendorId, start, slice }) {
  const left = available(vendorId);
  const list = must(api('GET', `/v1/vendors/${vendorId}/withdrawals`, undefined, { name: 'GET /v1/vendors/:id/withdrawals' }), 200, 'withdrawals');
  const rows = Array.isArray(list) ? list : list.data;
  const taken = rows.filter((w) => w.status !== 'failed').reduce((sum, w) => sum + BigInt(w.amount), 0n);

  console.log(`start ${start}, slice ${slice}, withdrawals ${rows.length}, left ${left}`);
  check(null, {
    'exactly as many withdrawals as the balance covers': () => BigInt(rows.length) === BigInt(start) / BigInt(slice),
    'every kobo is accounted for': () => left + taken === BigInt(start),
    'what is left is less than one slice': () => left >= 0n && left < BigInt(slice),
  });
  const report = reconcile();
  check(report, { 'books balance after the race': (r) => r.ok });
}
