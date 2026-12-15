// Shared helpers for the k6 scripts. Run them with `npm run load -- <script>`
// (scripts/load.mjs), which starts k6 in Docker against a local API.
import http from 'k6/http';
import { check, fail, sleep } from 'k6';

export const BASE = __ENV.BASE_URL || 'http://host.docker.internal:3000';
const KEY = __ENV.API_KEY || 'sk_dev_marketplace_demo';

const JSON_HEADERS = { 'content-type': 'application/json' };

/**
 * A call to the API with the tenant's secret key. POSTs carry an
 * Idempotency-Key: a fresh one unless `key` is given. `name` groups URLs with
 * ids in them under one label in the results.
 */
export function api(method, path, body, { key, name } = {}) {
  const headers = { ...JSON_HEADERS, authorization: `Bearer ${KEY}` };
  if (method === 'POST') headers['idempotency-key'] = key ?? crypto.randomUUID();
  return http.request(method, `${BASE}${path}`, body === undefined ? null : JSON.stringify(body), {
    headers,
    tags: { name: name ?? `${method} ${path}` },
    responseCallback: http.expectedStatuses({ min: 200, max: 299 }, 409, 422),
  });
}

/** The fake Paystack's /dev routes: no key, never counted as API traffic. */
export function dev(path, body) {
  const res = http.post(`${BASE}/dev${path}`, JSON.stringify(body ?? {}), { headers: JSON_HEADERS, tags: { name: 'dev', kind: 'dev' } });
  if (res.status !== 200) fail(`dev ${path}: HTTP ${res.status} ${res.body}`);
  return res.json();
}

export function must(res, status, what) {
  if (res.status !== status) fail(`${what}: expected HTTP ${status}, got ${res.status} ${res.body}`);
  return res.json();
}

export function createVendor(name) {
  return must(api('POST', '/v1/vendors', { name, paystackRecipientCode: 'RCP_load', kycTier: 1 }, { name: 'POST /v1/vendors' }), 201, 'create vendor');
}

/**
 * Polls until the charge.success webhook has been applied; returns the seconds
 * it took. Backs off like a checkout page would (0.25s, 0.5s, 1s, then every
 * 2s), so a slow inbox doesn't turn the test into a flood of status checks.
 */
export function waitUntilPaid(orderId, timeoutSeconds = 30) {
  const started = Date.now();
  for (let wait = 0.25; ; wait = Math.min(wait * 2, 2)) {
    const order = api('GET', `/v1/orders/${orderId}`, undefined, { name: 'GET /v1/orders/:id' });
    if (order.status === 200 && order.json('status') !== 'awaiting_payment') return { order: order.json(), seconds: (Date.now() - started) / 1000 };
    if (Date.now() - started > timeoutSeconds * 1000) fail(`order ${orderId} not paid after ${timeoutSeconds}s`);
    sleep(wait);
  }
}

/** Runs every background job once, then the reconciliation; reports each check. */
export function reconcile() {
  dev('/jobs/run');
  const report = must(api('GET', '/v1/reconciliation', undefined, { name: 'GET /v1/reconciliation' }), 200, 'reconciliation');
  for (const c of report.checks) check(c, { [`recon: ${c.name}`]: (x) => x.ok });
  return report;
}
