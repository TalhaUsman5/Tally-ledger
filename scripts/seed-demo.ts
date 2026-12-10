/**
 * Demo history for the vendor dashboard: six months of orders, settlements,
 * refunds, payout releases, withdrawals and an FX conversion for three vendors.
 *
 * Running the live flows would stamp everything "today", so this is written as
 * a *historical import*: each event goes through LedgerService.post with an
 * `effectiveAt` (the accounting date), in chronological order, using the same
 * journal keys and account codes as the live services. Reconciliation runs at
 * the end and the script fails if the books don't agree.
 *
 *   npm run db:seed && npm run db:seed-demo
 */
import { randomUUID } from 'node:crypto';
import { sha256 } from '../src/common/hash.js';
import { commissionOf, splitRefund } from '../src/common/money.js';
import { loadConfig } from '../src/config.js';
import { Database, type Sql } from '../src/db/database.js';
import {
  AccountsService,
  escrowAccount,
  SystemAccounts,
  vendorAvailableAccount,
  vendorPendingAccount,
} from '../src/ledger/accounts.service.js';
import { LedgerService } from '../src/ledger/ledger.service.js';
import { ReconService } from '../src/recon/recon.service.js';
import { DEMO_API_KEY } from './demo-constants.js';

const DAY = 86_400_000;
const HOLD_DAYS = 7;

const ledger = new LedgerService();
const accounts = new AccountsService();

// Deterministic randomness, so every developer gets the same demo.
function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface VendorPlan {
  name: string;
  recipient: string;
  ngnPrices: number[]; // naira
  usdPrices: number[]; // dollars
  ordersPerMonth: [number, number]; // ramps from first to second over six months
  usdShare: number;
  withdrawEveryDays: number;
  fx: boolean;
}

const VENDORS: VendorPlan[] = [
  {
    name: 'Adire Atelier',
    recipient: 'RCP_adireatelier01',
    ngnPrices: [12_500, 18_000, 24_500, 32_000, 45_000, 68_000],
    usdPrices: [35, 60, 95, 140],
    ordersPerMonth: [9, 18],
    usdShare: 0.12,
    withdrawEveryDays: 14,
    fx: true,
  },
  {
    name: 'Mama Put Kitchen',
    recipient: 'RCP_mamaputkitchen',
    ngnPrices: [3_500, 5_200, 7_800, 9_500],
    usdPrices: [],
    ordersPerMonth: [20, 26],
    usdShare: 0,
    withdrawEveryDays: 7,
    fx: false,
  },
  {
    name: 'Ikeja Gadget Hub',
    recipient: 'RCP_ikejagadgethub',
    ngnPrices: [28_000, 65_000, 120_000, 245_000],
    usdPrices: [180, 320],
    ordersPerMonth: [4, 7],
    usdShare: 0.1,
    withdrawEveryDays: 21,
    fx: false,
  },
];

type Event =
  | { at: Date; type: 'order'; order: PlannedOrder }
  | { at: Date; type: 'charge'; order: PlannedOrder }
  | { at: Date; type: 'settle'; order: PlannedOrder }
  | { at: Date; type: 'refund'; order: PlannedOrder; amount: bigint }
  | { at: Date; type: 'release'; order: PlannedOrder }
  | { at: Date; type: 'withdraw'; vendorId: string; currency: string; fail: boolean }
  | { at: Date; type: 'fx'; vendorId: string; amount: bigint };

interface PlannedOrder {
  id: string;
  vendorId: string;
  currency: string;
  amount: bigint;
  buyer: string;
}

const BUYERS = ['amaka', 'tunde', 'chioma', 'ifeoma', 'segun', 'zainab', 'emeka', 'bola', 'kemi', 'yusuf', 'ada', 'femi'];
const at = (ms: number) => new Date(Math.min(ms, Date.now() - 60_000));

function plan(vendorId: string, p: VendorPlan, rand: () => number): Event[] {
  const events: Event[] = [];
  const now = Date.now();
  const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)]!;

  for (let m = 5; m >= 0; m--) {
    const [lo, hi] = p.ordersPerMonth;
    const count = Math.round(lo + ((hi - lo) * (5 - m)) / 5 + (rand() - 0.5) * 4);
    for (let i = 0; i < count; i++) {
      const created = now - m * 30 * DAY - rand() * 30 * DAY;
      if (created > now - 3_600_000) continue;
      const usd = p.usdPrices.length > 0 && rand() < p.usdShare;
      const qty = rand() < 0.2 ? 2 : 1;
      const order: PlannedOrder = {
        id: randomUUID(),
        vendorId,
        currency: usd ? 'USD' : 'NGN',
        amount: BigInt((usd ? pick(p.usdPrices) : pick(p.ngnPrices)) * qty * 100),
        buyer: `${pick(BUYERS)}${Math.floor(rand() * 90 + 10)}@example.com`,
      };
      const age = now - created;
      events.push({ at: new Date(created), type: 'order', order });
      if (age < DAY && rand() < 0.35) continue; // still awaiting payment

      const paid = created + (5 + rand() * 50) * 60_000;
      events.push({ at: at(paid), type: 'charge', order });
      if (age < 3 * DAY && rand() < 0.5) continue; // paid, not yet delivered

      const settled = paid + (0.5 + rand() * 2.5) * DAY;
      if (settled >= now) continue;
      events.push({ at: new Date(settled), type: 'settle', order });

      const release = settled + HOLD_DAYS * DAY;
      if (rand() < 0.1) {
        const refundAt = settled + (0.5 + rand() * 5) * DAY;
        if (refundAt < Math.min(release, now)) {
          const share = rand() < 0.4 ? 1 : 0.25 + rand() * 0.5;
          const amount = (order.amount * BigInt(Math.round(share * 100))) / 100n;
          if (amount > 0n) events.push({ at: new Date(refundAt), type: 'refund', order, amount });
        }
      }
      if (release < now) events.push({ at: new Date(release), type: 'release', order });
    }
  }

  // Withdrawals on a regular cadence; the second one bounces.
  let n = 0;
  for (let t = now - 170 * DAY; t < now - DAY; t += p.withdrawEveryDays * DAY) {
    events.push({ at: new Date(t + rand() * DAY), type: 'withdraw', vendorId, currency: 'NGN', fail: n++ === 1 });
  }
  if (p.usdPrices.length) {
    events.push({ at: new Date(now - 20 * DAY), type: 'withdraw', vendorId, currency: 'USD', fail: false });
  }
  if (p.fx) events.push({ at: new Date(now - 58 * DAY), type: 'fx', vendorId, amount: 15_000_000n });
  return events;
}

async function apply(sql: Sql, tenantId: string, e: Event): Promise<void> {
  const acct = (spec: Parameters<AccountsService['ensure']>[2], ccy: string) => accounts.ensure(sql, tenantId, spec, ccy);
  const post = (key: string, kind: string, lines: { accountId: string; amount: bigint }[], metadata: Record<string, unknown>) =>
    ledger.post(sql, { tenantId, idempotencyKey: key, kind, metadata, effectiveAt: e.at, lines: lines.filter((l) => l.amount !== 0n) });

  switch (e.type) {
    case 'order': {
      const o = e.order;
      await sql.exec(
        `INSERT INTO orders (id, tenant_id, vendor_id, idempotency_key, buyer_email, currency, amount, commission_bps, status,
                             paystack_reference, authorization_url, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 1000, 'awaiting_payment', $8, $9, $10)`,
        [o.id, tenantId, o.vendorId, `seed:${o.id}`, o.buyer, o.currency, o.amount.toString(), `ord-${o.id}`, `https://checkout.paystack.test/${o.id.slice(0, 8)}`, e.at],
      );
      return;
    }
    case 'charge': {
      const o = e.order;
      const fees = [(o.amount * 150n) / 10_000n, 200_000n].reduce((a, b) => (a < b ? a : b));
      const escrow = await acct(escrowAccount(o.id), o.currency);
      await post(`charge:ord-${o.id}`, 'charge_captured', [
        { accountId: (await acct(SystemAccounts.paystackBalance, o.currency)).id, amount: o.amount - fees },
        { accountId: (await acct(SystemAccounts.paystackFees, o.currency)).id, amount: fees },
        { accountId: escrow.id, amount: -o.amount },
      ], { orderId: o.id, reference: `ord-${o.id}` });
      await sql.exec(`UPDATE orders SET status = 'paid', paid_at = $2, paystack_fee = $3 WHERE id = $1`, [o.id, e.at, fees.toString()]);
      return;
    }
    case 'settle': {
      const o = e.order;
      const commission = commissionOf(o.amount, 1000);
      await post(`settle:${o.id}`, 'order_settled', [
        { accountId: (await acct(escrowAccount(o.id), o.currency)).id, amount: o.amount },
        { accountId: (await acct(vendorPendingAccount(o.vendorId), o.currency)).id, amount: -(o.amount - commission) },
        { accountId: (await acct(SystemAccounts.commission, o.currency)).id, amount: -commission },
      ], { orderId: o.id });
      await sql.exec(
        `INSERT INTO payout_holds (id, tenant_id, order_id, vendor_id, currency, settled_amount, vendor_amount, commission_amount, release_at, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'infinity', 'pending')`,
        // release_at is parked at 'infinity' while history is imported: a running API's
        // payout job would otherwise release these back-dated holds before the seed's own
        // refund and release events reach them. finishHolds() restores the real dates.
        [randomUUID(), tenantId, o.id, o.vendorId, o.currency, o.amount.toString(), (o.amount - commission).toString(), commission.toString()],
      );
      await sql.exec(`UPDATE orders SET status = 'settled', settled_at = $2 WHERE id = $1`, [o.id, e.at]);
      return;
    }
    case 'refund': {
      const o = e.order;
      const hold = await sql.one<{ id: string; settled_amount: bigint; commission_amount: bigint; refunded_total: bigint; vendor_refunded: bigint }>(
        `SELECT * FROM payout_holds WHERE order_id = $1 FOR UPDATE`,
        [o.id],
      );
      const amount = e.amount > hold.settled_amount - hold.refunded_total ? hold.settled_amount - hold.refunded_total : e.amount;
      if (amount <= 0n) return;
      const { vendorPart, feePart } = splitRefund({
        amount,
        settledAmount: hold.settled_amount,
        commissionAmount: hold.commission_amount,
        refundedTotal: hold.refunded_total,
        vendorRefunded: hold.vendor_refunded,
      });
      const id = randomUUID();
      const clearing = await acct(SystemAccounts.refundsClearing, o.currency);
      const { journal } = await post(`refund:${id}:hold`, 'refund_initiated', [
        { accountId: (await acct(vendorPendingAccount(o.vendorId), o.currency)).id, amount: vendorPart },
        { accountId: (await acct(SystemAccounts.commission, o.currency)).id, amount: feePart },
        { accountId: clearing.id, amount: -amount },
      ], { refundId: id, orderId: o.id, stage: 'settled' });
      await post(`refund:${id}:complete`, 'refund_completed', [
        { accountId: clearing.id, amount },
        { accountId: (await acct(SystemAccounts.paystackBalance, o.currency)).id, amount: -amount },
      ], { refundId: id, orderId: o.id });
      await sql.exec(`UPDATE payout_holds SET refunded_total = refunded_total + $2, vendor_refunded = vendor_refunded + $3 WHERE id = $1`, [
        hold.id,
        amount.toString(),
        vendorPart.toString(),
      ]);
      await sql.exec(`UPDATE orders SET refunded_amount = refunded_amount + $2 WHERE id = $1`, [o.id, amount.toString()]);
      await sql.exec(
        `INSERT INTO refunds (id, tenant_id, order_id, idempotency_key, currency, amount, stage, vendor_part, fee_part, status,
                              provider_refund_id, hold_journal_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'settled', $7, $8, 'processed', $9, $10, $11, $11)`,
        [id, tenantId, o.id, `seed:${id}`, o.currency, amount.toString(), vendorPart.toString(), feePart.toString(), `demo-${id.slice(0, 8)}`, journal.id, e.at],
      );
      return;
    }
    case 'release': {
      const o = e.order;
      const hold = await sql.one<{ id: string; vendor_amount: bigint; vendor_refunded: bigint }>(
        `SELECT * FROM payout_holds WHERE order_id = $1 FOR UPDATE`,
        [o.id],
      );
      const amount = hold.vendor_amount - hold.vendor_refunded;
      if (amount > 0n) {
        await post(`payout_release:${hold.id}`, 'payout_released', [
          { accountId: (await acct(vendorPendingAccount(o.vendorId), o.currency)).id, amount },
          { accountId: (await acct(vendorAvailableAccount(o.vendorId), o.currency)).id, amount: -amount },
        ], { holdId: hold.id, orderId: o.id });
      }
      await sql.exec(`UPDATE payout_holds SET status = 'released', released_at = $2, release_at = $2 WHERE id = $1`, [hold.id, e.at]);
      return;
    }
    case 'withdraw': {
      const available = await acct(vendorAvailableAccount(e.vendorId), e.currency);
      const balance = await accounts.balance(sql, available);
      const step = e.currency === 'USD' ? 1_000n : 100_000n; // $10 / ₦1,000
      const amount = ((balance * 85n) / 100n / step) * step;
      if (amount < step * 5n) return;
      const id = randomUUID();
      const clearing = await acct(SystemAccounts.withdrawalsClearing, e.currency);
      const { journal } = await post(`withdrawal:${id}:hold`, 'withdrawal_initiated', [
        { accountId: available.id, amount },
        { accountId: clearing.id, amount: -amount },
      ], { withdrawalId: id, vendorId: e.vendorId });
      const recipient = await sql.one<{ paystack_recipient_code: string }>(`SELECT paystack_recipient_code FROM vendors WHERE id = $1`, [e.vendorId]);
      if (e.fail) {
        await ledger.reverse(sql, {
          tenantId,
          journalId: journal.id,
          idempotencyKey: `withdrawal:${id}:release`,
          kind: 'withdrawal_failed',
          metadata: { withdrawalId: id, outcome: 'failed' },
          effectiveAt: new Date(e.at.getTime() + 2 * 3_600_000),
        });
      } else {
        await post(`withdrawal:${id}:complete`, 'withdrawal_completed', [
          { accountId: clearing.id, amount },
          { accountId: (await acct(SystemAccounts.paystackBalance, e.currency)).id, amount: -amount },
        ], { withdrawalId: id });
      }
      await sql.exec(
        `INSERT INTO withdrawals (id, tenant_id, vendor_id, idempotency_key, currency, amount, recipient_code, status, hold_journal_id,
                                  provider_transfer_code, failure_reason, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)`,
        [id, tenantId, e.vendorId, `seed:${id}`, e.currency, amount.toString(), recipient.paystack_recipient_code, e.fail ? 'failed' : 'completed', journal.id, `TRF_${id.slice(0, 10)}`, e.fail ? 'Account name mismatch' : null, e.at],
      );
      return;
    }
    case 'fx': {
      const ngn = await acct(vendorAvailableAccount(e.vendorId), 'NGN');
      if ((await accounts.balance(sql, ngn)) < e.amount) return;
      const toAmount = (e.amount * 99n) / 155_000n; // ₦1,550/$ less a 1% spread
      const quoteId = randomUUID();
      const { journal } = await post(`fx:${quoteId}`, 'fx_conversion', [
        { accountId: ngn.id, amount: e.amount },
        { accountId: (await acct(SystemAccounts.fxTrading, 'NGN')).id, amount: -e.amount },
        { accountId: (await acct(SystemAccounts.fxTrading, 'USD')).id, amount: toAmount },
        { accountId: (await acct(vendorAvailableAccount(e.vendorId), 'USD')).id, amount: -toAmount },
      ], { quoteId, rate: '0.00063870' });
      await sql.exec(
        `INSERT INTO fx_quotes (id, tenant_id, vendor_id, from_currency, to_currency, from_amount, to_amount, rate, expires_at, used_at, journal_id, created_at)
         VALUES ($1, $2, $3, 'NGN', 'USD', $4, $5, '0.00063870', $6, $6, $7, $6)`,
        [quoteId, tenantId, e.vendorId, e.amount.toString(), toAmount.toString(), e.at, journal.id],
      );
      return;
    }
  }
}

/** Gives holds the seed didn't release their real release date (settlement + hold period). */
async function finishHolds(sql: Sql, tenantId: string): Promise<void> {
  await sql.exec(
    `UPDATE payout_holds h SET release_at = o.settled_at + make_interval(days => $2)
       FROM orders o
      WHERE o.id = h.order_id AND h.tenant_id = $1 AND h.status = 'pending' AND h.release_at = 'infinity'`,
    [tenantId, HOLD_DAYS],
  );
}

const db = new Database(loadConfig().databaseUrl);
try {
  const tenant = await db.sql.maybeOne<{ id: string }>(`SELECT id FROM tenants WHERE api_key_hash = $1`, [sha256(DEMO_API_KEY)]);
  if (!tenant) throw new Error('Demo tenant missing: run "npm run db:seed" first');

  const existing = await db.sql.many<{ name: string }>(`SELECT name FROM vendors WHERE tenant_id = $1 AND name = ANY($2::text[])`, [
    tenant.id,
    VENDORS.map((v) => v.name),
  ]);
  if (existing.length) {
    console.log(`Demo vendors already exist (${existing.map((v) => v.name).join(', ')}); nothing to do.`);
  } else {
    // One transaction for the whole import: if the connection drops part-way,
    // nothing is committed and the seed can simply be run again.
    const imported = await db.tx(
      async (sql) => {
        const rand = rng(20261210);
        const events: Event[] = [];
        for (const p of VENDORS) {
          const v = await sql.one<{ id: string }>(
            `INSERT INTO vendors (tenant_id, name, paystack_recipient_code, created_at) VALUES ($1, $2, $3, now() - interval '190 days') RETURNING id`,
            [tenant.id, p.name, p.recipient],
          );
          events.push(...plan(v.id, p, rand));
        }
        const order = { order: 0, charge: 1, settle: 2, refund: 3, release: 4, fx: 5, withdraw: 6 } as const;
        events.sort((a, b) => a.at.getTime() - b.at.getTime() || order[a.type] - order[b.type]);
        let done = 0;
        for (const e of events) {
          await apply(sql, tenant.id, e);
          if (++done % 100 === 0) process.stdout.write(`  ${done}/${events.length} events\r`);
        }
        await finishHolds(sql, tenant.id);
        return events.length;
      },
      { retries: 0 },
    );
    console.log(`Imported ${imported} events for ${VENDORS.length} vendors.`);
  }

  const recon = await new ReconService(db).run(tenant.id);
  for (const c of recon.checks) console.log(`  ${c.ok ? '✓' : '✗'} ${c.name}${c.ok ? '' : ` ${JSON.stringify(c.breaks)}`}`);
  if (!recon.ok) {
    console.error('Reconciliation failed after seeding.');
    process.exitCode = 1;
  }
} finally {
  await db.close();
}
