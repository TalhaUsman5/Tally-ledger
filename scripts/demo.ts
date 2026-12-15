/**
 * Narrated walkthrough against a running server (npm run dev, fake Paystack):
 *   npm run db:up && npm run db:migrate && npm run db:seed && npm run dev
 *   npm run demo
 */
import { randomUUID } from 'node:crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const KEY = process.env.API_KEY ?? 'sk_dev_marketplace_demo';

const naira = (kobo: string) => `₦${(Number(kobo) / 100).toLocaleString('en-NG', { minimumFractionDigits: 2 })}`;
const step = (title: string) => console.log(`\n\x1b[1m▸ ${title}\x1b[0m`);
const show = (label: string, value: unknown) => console.log(`  ${label.padEnd(26)} ${typeof value === 'string' ? value : JSON.stringify(value)}`);

async function call(method: string, path: string, body?: object, opts: { key?: string | null; auth?: boolean } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.auth !== false) headers.authorization = `Bearer ${KEY}`;
  const idem = opts.key === undefined ? (method === 'POST' ? randomUUID() : null) : opts.key;
  if (idem) headers['idempotency-key'] = idem;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json();
  return { status: res.status, body: json, replayed: res.headers.get('idempotent-replayed') === 'true' };
}

async function balances(vendorId: string) {
  const res = await call('GET', `/v1/vendors/${vendorId}/balances`);
  const ngn = res.body.balances.find((b: { currency: string }) => b.currency === 'NGN') ?? { available: '0', pending: '0', owed: '0' };
  const owed = BigInt(ngn.owed ?? '0') > 0n ? ` · owes ${naira(ngn.owed)}` : '';
  show('vendor balance', `available ${naira(ngn.available)} · pending ${naira(ngn.pending)}${owed}`);
}

/** The bank statement goes up as CSV, as a bank exports it. */
async function uploadStatement(csv: string) {
  const res = await fetch(`${BASE}/v1/ops/bank-statements?currency=NGN&fileName=statement.csv`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'text/csv' },
    body: csv,
  });
  return { status: res.status, body: await res.json() };
}

const runJobs = (now?: Date) => call('POST', '/dev/jobs/run', now ? { now: now.toISOString() } : {}, { auth: false, key: null });

step('Create a vendor');
const vendor = await call('POST', '/v1/vendors', { name: 'Ada Foods', paystackRecipientCode: 'RCP_demo123', kycTier: 1 }, { key: null });
show('vendor', vendor.body.id);

step('Buyer places a ₦25,000 order (sent twice with the same Idempotency-Key)');
const orderKey = randomUUID();
const orderBody = { vendorId: vendor.body.id, currency: 'NGN', amount: '2500000', buyerEmail: 'buyer@example.com' };
const order = await call('POST', '/v1/orders', orderBody, { key: orderKey });
const retry = await call('POST', '/v1/orders', orderBody, { key: orderKey });
show('order', `${order.body.id} (${order.body.status})`);
show('retry → same order?', `${retry.body.id === order.body.id}, replayed header: ${retry.replayed}`);

step('Paystack charge succeeds; the webhook arrives 3 times');
const hook = await call('POST', `/dev/paystack/charges/${order.body.paystackReference}/succeed`, { deliveries: 3 }, { auth: false, key: null });
show('deliveries / stored', `${hook.body.deliveries} / ${hook.body.stored}`);
await runJobs();
const paid = await call('GET', `/v1/orders/${order.body.id}`);
show('order', `${paid.body.status}, Paystack fee ${naira(paid.body.paystackFee)} (absorbed by the platform)`);

step('Buyer confirms delivery → escrow released: 10% commission plus 7.5% VAT on it; the vendor share enters the 7-day refund window');
await call('POST', `/v1/orders/${order.body.id}/fulfil`);
await balances(vendor.body.id);

step('Partial refund of ₦5,000 during the window → clawed back pro rata');
const refund = await call('POST', `/v1/orders/${order.body.id}/refunds`, { amount: '500000' });
const commissionBack = (BigInt(refund.body.feePart) - BigInt(refund.body.vatPart)).toString();
show('refund', `${refund.body.status}: vendor ${naira(refund.body.vendorPart)} + commission ${naira(commissionBack)} + VAT ${naira(refund.body.vatPart)}`);
await call('POST', `/dev/paystack/refunds/${refund.body.providerRefundId}/processed`, {}, { auth: false, key: null });
await balances(vendor.body.id);

step('Fast-forward 8 days → payout released');
await runJobs(new Date(Date.now() + 8 * 86_400_000));
await balances(vendor.body.id);

step('Vendor withdraws ₦10,000 to their bank; Paystack confirms');
const w = await call('POST', `/v1/vendors/${vendor.body.id}/withdrawals`, { currency: 'NGN', amount: '1000000' });
show('withdrawal', w.body.status ?? `HTTP ${w.status} ${w.body.error?.code}`);
await call('POST', `/dev/paystack/transfers/${w.body.id}/success`, {}, { auth: false, key: null });
await runJobs();
show('withdrawal', (await call('GET', `/v1/withdrawals/${w.body.id}`)).body.status);
await balances(vendor.body.id);

step('Try to withdraw more than is available');
const over = await call('POST', `/v1/vendors/${vendor.body.id}/withdrawals`, { currency: 'NGN', amount: '2000000' });
show(`HTTP ${over.status}`, over.body.error.code);

step('The buyer’s bank disputes the order (a chargeback) after the vendor was paid');
// ₦25,000 was paid and ₦5,000 refunded, so ₦20,000 is still in dispute.
const disputed = await call('POST', `/dev/paystack/charges/${order.body.paystackReference}/dispute`, { amount: '2000000', reason: 'fraud' }, { auth: false, key: null });
await runJobs();
show('order', `${naira((await call('GET', `/v1/orders/${order.body.id}`)).body.disputedAmount)} set aside`);
await balances(vendor.body.id);

step('The bank decides for the buyer; the vendor’s next sale pays off what they owe');
await call('POST', `/dev/paystack/disputes/${disputed.body.disputeId}/lost`, {}, { auth: false, key: null });
await runJobs();
const next = await call('POST', '/v1/orders', { ...orderBody, amount: '1500000' });
await call('POST', `/dev/paystack/charges/${next.body.paystackReference}/succeed`, {}, { auth: false, key: null });
await runJobs();
await call('POST', `/v1/orders/${next.body.id}/fulfil`);
await runJobs(new Date(Date.now() + 8 * 86_400_000));
await balances(vendor.body.id);

step('Paystack settles to the bank; the statement shows it arrived (three-way reconciliation)');
const today = new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);
await call('POST', '/dev/paystack/settle', { on: today }, { auth: false, key: null });
const settlements = await call('GET', `/v1/ops/settlements?from=${today}&to=${today}`);
const s = settlements.body.data.find((x: { status: string }) => x.status === 'in_transit') ?? settlements.body.data[0];
show('Paystack paid out', `${naira(s.amount)} = charges ${naira(s.gross)} − fees ${naira(s.fees)} − refunds and chargebacks ${naira(s.deductions)}`);
show('ledger vs Paystack', s.breaks === 0 ? 'every line agrees' : `${s.breaks} break(s)`);
const day = today.split('-').reverse().join('/');
const statement = await uploadStatement(
  `Trans Date,Narration,Debit,Credit,Balance\n${day},PAYSTACK SETTLEMENT ${s.providerSettlementId},,${(Number(s.amount) / 100).toFixed(2)},\n${day},SMS ALERT CHARGES,4.00,,\n`,
);
show('bank statement', `${statement.body.lines} lines read, ${statement.body.matched} settlement matched to its deposit`);
const after = await call('GET', `/v1/ops/settlements/${s.id}`);
show('settlement', `${after.body.status}, ${after.body.deposit ? `arrived ${after.body.deposit.postedOn}` : 'not seen at the bank'}`);

step('Reconciliation');
const recon = await call('GET', '/v1/reconciliation');
for (const c of recon.body.checks) show(c.name, c.ok ? '✓' : `✗ ${JSON.stringify(c.breaks)}`);
console.log(`\nOpen the API docs at ${BASE}/docs`);
