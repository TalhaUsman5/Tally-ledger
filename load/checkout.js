// Checkout under load: the money path end to end, at a steady arrival rate.
// Each iteration places an order (1 in 10 is sent twice with the same
// Idempotency-Key), pays it through the charge.success webhook, waits for the
// ledger to apply it, and confirms delivery, which releases escrow into the
// commission, VAT and the vendor's refund window. Afterwards every
// reconciliation check must still pass: speed is only half the result.
//
//   npm run load -- checkout.js            (RATE=20 DURATION=60s by default)
import { check } from 'k6';
import { Counter, Trend } from 'k6/metrics';
import { api, createVendor, dev, reconcile, waitUntilPaid } from './lib.js';

const RATE = Number(__ENV.RATE || 20); // checkouts started per second
const DURATION = __ENV.DURATION || '60s';
const VENDORS = Number(__ENV.VENDORS || 20);

// When a checkout page polling with backoff sees the order paid (coarse: it moves in poll steps).
// The inbox's own lag (received → processed) is in webhook_events; see docs/DESIGN.md §32.
const paidAfter = new Trend('time_to_paid_seen', true);
const checkouts = new Counter('checkouts_completed');
const replays = new Counter('idempotent_replays');

export const options = {
  scenarios: {
    checkout: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: RATE * 4,
      maxVUs: RATE * 10,
    },
  },
  thresholds: {
    'http_req_failed{kind:api}': ['rate<0.01'],
    'http_req_duration{name:POST /v1/orders}': ['p(95)<250'],
    'http_req_duration{name:POST /v1/orders/:id/fulfil}': ['p(95)<400'],
    'http_req_duration{name:GET /v1/orders/:id}': ['p(95)<100'],
    time_to_paid_seen: ['p(95)<4000'],
    checks: ['rate==1'],
    dropped_iterations: ['count<' + Math.ceil(RATE * 0.02 * 60)],
  },
  tags: { kind: 'api' },
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
};

export function setup() {
  const vendors = [];
  for (let i = 0; i < VENDORS; i++) vendors.push(createVendor(`Load vendor ${i + 1}`).id);
  return { vendors };
}

export default function ({ vendors }) {
  const vendorId = vendors[Math.floor(Math.random() * vendors.length)];
  const amount = String(100_000 + Math.floor(Math.random() * 4_900_000)); // ₦1,000 to ₦50,000 in kobo
  const body = { vendorId, currency: 'NGN', amount, buyerEmail: 'buyer@example.com' };
  const key = crypto.randomUUID();

  const placed = api('POST', '/v1/orders', body, { key, name: 'POST /v1/orders' });
  if (!check(placed, { 'order created': (r) => r.status === 201 })) return;
  const order = placed.json();

  if (Math.random() < 0.1) {
    const again = api('POST', '/v1/orders', body, { key, name: 'POST /v1/orders' });
    const same = check(again, {
      'retry returns the same order': (r) => r.status === 201 && r.json('id') === order.id,
      'retry is marked as a replay': (r) => r.headers['Idempotent-Replayed'] === 'true',
    });
    if (same) replays.add(1);
  }

  dev(`/paystack/charges/${order.paystackReference}/succeed`);
  const { order: paid, seconds } = waitUntilPaid(order.id);
  paidAfter.add(seconds * 1000);
  check(paid, { 'order paid': (o) => o.status === 'paid' });

  const fulfilled = api('POST', `/v1/orders/${order.id}/fulfil`, undefined, { name: 'POST /v1/orders/:id/fulfil' });
  if (check(fulfilled, { 'order fulfilled': (r) => r.status === 200 && r.json('status') === 'settled' })) checkouts.add(1);
}

export function teardown() {
  const report = reconcile();
  check(report, { 'books balance after the run': (r) => r.ok });
}
