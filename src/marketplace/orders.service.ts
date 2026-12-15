import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Errors } from '../common/errors.js';
import type { Tenant } from '../common/http.js';
import { type Currency, settlementSplit } from '../common/money.js';
import { Database } from '../db/database.js';
import {
  AccountsService,
  escrowAccount,
  SystemAccounts,
  vendorPendingAccount,
} from '../ledger/accounts.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import type { PostingLine } from '../ledger/ledger.types.js';
import { PAYMENT_PROVIDER, type PaymentProvider, ProviderRejectedError, ProviderUnavailableError } from '../payments/provider.js';
import { recordReconException } from '../recon/exceptions.js';
import type { OrderRow, PayoutHoldRow } from './rows.js';
import { VendorsService } from './vendors.service.js';

export const nonZero = (lines: PostingLine[]) => lines.filter((l) => l.amount !== 0n);

/**
 * Order lifecycle:  awaiting_payment ──charge.success──▶ paid (money in escrow)
 *                   paid ──fulfil──▶ settled (vendor share in vendor:pending until release_at)
 * Refunds can happen while paid (from escrow) or settled-but-not-released
 * (clawed back from vendor:pending and commission).
 */
@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(LedgerService) private readonly ledger: LedgerService,
    @Inject(AccountsService) private readonly accounts: AccountsService,
    @Inject(VendorsService) private readonly vendors: VendorsService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
  ) {}

  async create(
    tenant: Tenant,
    input: { vendorId: string; currency: Currency; amount: bigint; buyerEmail: string },
    idempotencyKey: string,
  ): Promise<OrderRow> {
    let order = await this.db.tx(async (sql) => {
      const existing = await sql.maybeOne<OrderRow>(
        `SELECT * FROM orders WHERE tenant_id = $1 AND idempotency_key = $2`,
        [tenant.id, idempotencyKey],
      );
      if (existing) return existing;
      await this.vendors.get(sql, tenant.id, input.vendorId);
      const id = randomUUID();
      return sql.one<OrderRow>(
        `INSERT INTO orders (id, tenant_id, vendor_id, idempotency_key, buyer_email, currency, amount, commission_bps, vat_bps, status, paystack_reference)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'awaiting_payment', $10) RETURNING *`,
        [id, tenant.id, input.vendorId, idempotencyKey, input.buyerEmail, input.currency, input.amount.toString(), tenant.commissionBps, tenant.vatBps, `ord-${id}`],
      );
    }, { tenantId: tenant.id });

    // The provider call happens after the order is committed and never inside
    // a database transaction. On failure the client retries with the same key.
    if (order.status === 'awaiting_payment' && !order.authorization_url) {
      try {
        const init = await this.provider.initializeCharge({
          email: order.buyer_email,
          amount: order.amount,
          currency: order.currency,
          reference: order.paystack_reference,
          metadata: { orderId: order.id, tenantId: tenant.id },
        });
        order = await this.db.tenant(tenant.id).one<OrderRow>(`UPDATE orders SET authorization_url = $2 WHERE id = $1 RETURNING *`, [
          order.id,
          init.authorizationUrl,
        ]);
      } catch (err) {
        if (err instanceof ProviderUnavailableError) throw Errors.providerUnavailable();
        if (err instanceof ProviderRejectedError) throw Errors.invalidState('provider_rejected', err.message);
        throw err;
      }
    }
    return order;
  }

  async get(tenantId: string, orderId: string): Promise<OrderRow> {
    const order = await this.db.tenant(tenantId).maybeOne<OrderRow>(`SELECT * FROM orders WHERE id = $1 AND tenant_id = $2`, [
      orderId,
      tenantId,
    ]);
    if (!order) throw Errors.notFound('Order');
    return order;
  }

  /**
   * Called by the webhook worker when the provider reports on a charge. The
   * webhook is a hint; the money only moves after the provider's verify
   * endpoint confirms the charge and its amount and currency match the order.
   */
  async syncCharge(reference: string): Promise<void> {
    const order = await this.db.sql.maybeOne<OrderRow>(`SELECT * FROM orders WHERE paystack_reference = $1`, [reference]);
    if (!order) {
      await recordReconException(this.db.sql, { tenantId: null, kind: 'unknown_charge_reference', reference });
      return;
    }
    if (order.status !== 'awaiting_payment') return; // already credited

    const charge = await this.provider.verifyCharge(reference);
    if (charge?.state === 'failed') return; // nothing to credit; the order stays awaiting payment
    if (!charge || charge.state !== 'succeeded') {
      // The webhook says paid, the provider disagrees or doesn't know yet: retry later.
      throw new Error(`charge ${reference} not verified (status: ${charge?.providerStatus ?? 'not found'})`);
    }
    if (charge.amount !== order.amount || charge.currency !== order.currency) {
      await recordReconException(this.db.sql, {
        tenantId: order.tenant_id,
        kind: 'charge_amount_mismatch',
        reference,
        details: { expected: { amount: order.amount, currency: order.currency }, got: { amount: charge.amount, currency: charge.currency } },
      });
      return;
    }

    await this.db.tx(async (sql) => {
      const locked = await sql.one<OrderRow>(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [order.id]);
      if (locked.status !== 'awaiting_payment') return;
      const t = order.tenant_id;
      const ccy = order.currency;
      const escrow = await this.accounts.ensure(sql, t, escrowAccount(order.id), ccy);
      const paystack = await this.accounts.ensure(sql, t, SystemAccounts.paystackBalance, ccy);
      const fees = await this.accounts.ensure(sql, t, SystemAccounts.paystackFees, ccy);
      // DR paystack balance (net), DR fee expense, CR escrow (gross): the buyer's
      // full payment is held for them; the platform absorbs the processing fee.
      await this.ledger.post(sql, {
        tenantId: t,
        idempotencyKey: `charge:${reference}`,
        kind: 'charge_captured',
        metadata: { orderId: order.id, reference },
        lines: nonZero([
          { accountId: paystack.id, amount: charge.amount - charge.fees },
          { accountId: fees.id, amount: charge.fees },
          { accountId: escrow.id, amount: -charge.amount },
        ]),
      });
      await sql.exec(`UPDATE orders SET status = 'paid', paid_at = now(), paystack_fee = $2 WHERE id = $1`, [
        order.id,
        charge.fees.toString(),
      ]);
    });
    this.logger.log(`order ${order.id} paid`);
  }

  /**
   * Buyer confirmed delivery: release escrow. The vendor's share goes to
   * vendor:pending (not withdrawable until the refund window ends), the
   * commission to revenue.
   */
  async fulfil(tenant: Tenant, orderId: string): Promise<OrderRow> {
    return this.db.tx(async (sql) => {
      const order = await sql.maybeOne<OrderRow>(`SELECT * FROM orders WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [
        orderId,
        tenant.id,
      ]);
      if (!order) throw Errors.notFound('Order');
      if (order.status === 'settled') return order;
      if (order.status !== 'paid') throw Errors.invalidState('order_not_paid', 'Only a paid order can be fulfilled');
      const inFlight = await sql.maybeOne(
        `SELECT 1 FROM refunds WHERE order_id = $1 AND status IN ('pending', 'processing', 'needs_review') LIMIT 1`,
        [order.id],
      );
      // A failing refund would return money to escrow after we emptied it.
      if (inFlight) throw Errors.invalidState('refund_in_progress', 'Wait for in-flight refunds before fulfilling');
      // Likewise a won dispute, and a lost one needs the money it set aside.
      const disputed = await sql.maybeOne(`SELECT 1 FROM disputes WHERE order_id = $1 AND status = 'open'`, [order.id]);
      if (disputed) throw Errors.invalidState('dispute_open', 'The buyer’s bank is disputing this payment; wait for its decision');

      const settled = order.amount - order.refunded_amount - order.disputed_amount;
      if (settled === 0n) throw Errors.invalidState('nothing_to_settle', 'Nothing is left to settle: the order was refunded or charged back');
      // The rates as they were when the order was placed.
      const { commission, vat, vendor: vendorShare } = settlementSplit(settled, order.commission_bps, order.vat_bps);

      const t = tenant.id;
      const ccy = order.currency;
      const escrow = await this.accounts.ensure(sql, t, escrowAccount(order.id), ccy);
      const pending = await this.accounts.ensure(sql, t, vendorPendingAccount(order.vendor_id), ccy);
      const revenue = await this.accounts.ensure(sql, t, SystemAccounts.commission, ccy);
      const vatPayable = await this.accounts.ensure(sql, t, SystemAccounts.vatPayable, ccy);
      await this.ledger.post(sql, {
        tenantId: t,
        idempotencyKey: `settle:${order.id}`,
        kind: 'order_settled',
        metadata: { orderId: order.id, commission: commission.toString(), vat: vat.toString() },
        lines: nonZero([
          { accountId: escrow.id, amount: settled },
          { accountId: pending.id, amount: -vendorShare },
          { accountId: revenue.id, amount: -commission },
          { accountId: vatPayable.id, amount: -vat },
        ]),
      });
      await sql.one<PayoutHoldRow>(
        `INSERT INTO payout_holds (id, tenant_id, order_id, vendor_id, currency, settled_amount, vendor_amount, commission_amount, vat_amount, release_at, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + make_interval(secs => $10), 'pending') RETURNING *`,
        [
          randomUUID(),
          t,
          order.id,
          order.vendor_id,
          ccy,
          settled.toString(),
          vendorShare.toString(),
          commission.toString(),
          vat.toString(),
          tenant.payoutHoldSeconds,
        ],
      );
      return sql.one<OrderRow>(`UPDATE orders SET status = 'settled', settled_at = now() WHERE id = $1 RETURNING *`, [
        order.id,
      ]);
    }, { tenantId: tenant.id });
  }
}
