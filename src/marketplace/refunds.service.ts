import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppError, Errors } from '../common/errors.js';
import type { Tenant } from '../common/http.js';
import { splitPlatformPart, splitRefund } from '../common/money.js';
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
import { nonZero } from './orders.service.js';
import type { OrderRow, PayoutHoldRow, RefundRow } from './rows.js';

const IN_FLIGHT = ['pending', 'processing', 'needs_review'];

/**
 * Refund lifecycle (money moves into system:clearing:refunds first, then out
 * to Paystack once the refund is processed):
 *
 *   pending ──provider accepted──▶ processing ──refund.processed──▶ processed
 *      │                                └──────refund.failed──────▶ failed (hold reversed)
 *      ├──provider rejected──▶ failed (hold reversed)
 *      └──outcome unknown──▶ needs_review (a human checks the dashboard)
 *
 * Paystack's refund API takes no client reference, so a timed-out request
 * cannot be safely retried. Retrying might refund twice; we escalate instead.
 */
@Injectable()
export class RefundsService {
  private readonly logger = new Logger(RefundsService.name);

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(LedgerService) private readonly ledger: LedgerService,
    @Inject(AccountsService) private readonly accounts: AccountsService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
  ) {}

  async create(tenant: Tenant, orderId: string, amount: bigint, idempotencyKey: string): Promise<RefundRow> {
    const refund = await this.db.tx(async (sql) => {
      const existing = await sql.maybeOne<RefundRow>(
        `SELECT * FROM refunds WHERE tenant_id = $1 AND idempotency_key = $2`,
        [tenant.id, idempotencyKey],
      );
      if (existing) return existing;

      const order = await sql.maybeOne<OrderRow>(`SELECT * FROM orders WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [
        orderId,
        tenant.id,
      ]);
      if (!order) throw Errors.notFound('Order');
      if (order.status === 'awaiting_payment') throw Errors.invalidState('order_not_paid', 'The order has not been paid');
      // The buyer's bank is already reversing the payment: a refund too would pay them twice.
      const disputed = await sql.maybeOne(`SELECT 1 FROM disputes WHERE order_id = $1 AND status = 'open'`, [order.id]);
      if (disputed) throw Errors.invalidState('dispute_open', 'The buyer’s bank is disputing this payment; it can’t also be refunded');
      const refundable = order.amount - order.refunded_amount - order.disputed_amount;
      if (amount > refundable) {
        throw new AppError(422, 'refund_exceeds_refundable', 'Refund exceeds the refundable amount', {
          refundable: refundable.toString(),
        });
      }

      const id = randomUUID();
      const t = tenant.id;
      const ccy = order.currency;
      const clearing = await this.accounts.ensure(sql, t, SystemAccounts.refundsClearing, ccy);
      let stage: RefundRow['stage'];
      let vendorPart = 0n;
      let feePart = 0n;
      let vatPart = 0n;
      let lines: PostingLine[];

      if (order.status === 'paid') {
        // Money is still in escrow: take it straight from there.
        stage = 'escrow';
        const escrow = await this.accounts.ensure(sql, t, escrowAccount(order.id), ccy);
        lines = [
          { accountId: escrow.id, amount },
          { accountId: clearing.id, amount: -amount },
        ];
      } else {
        // Settled: claw back from the vendor's pending share and the commission,
        // but only while the payout is still held.
        stage = 'settled';
        const hold = await sql.one<PayoutHoldRow>(`SELECT * FROM payout_holds WHERE order_id = $1 FOR UPDATE`, [order.id]);
        if (hold.status === 'released') {
          throw Errors.invalidState('refund_window_closed', 'The vendor has been paid out for this order');
        }
        // The marketplace's side (commission and VAT on it) is one share here...
        ({ vendorPart, feePart } = splitRefund({
          amount,
          settledAmount: hold.settled_amount,
          commissionAmount: hold.commission_amount + hold.vat_amount,
          refundedTotal: hold.refunded_total,
          vendorRefunded: hold.vendor_refunded,
        }));
        // ...divided between them here: VAT on a sale that's refunded is no longer owed.
        let commissionPart: bigint;
        ({ commissionPart, vatPart } = splitPlatformPart({
          feePart,
          feeRefundedBefore: hold.refunded_total - hold.vendor_refunded,
          commission: hold.commission_amount,
          vat: hold.vat_amount,
          vatRefunded: hold.vat_refunded,
        }));
        const pending = await this.accounts.ensure(sql, t, vendorPendingAccount(order.vendor_id), ccy);
        const revenue = await this.accounts.ensure(sql, t, SystemAccounts.commission, ccy);
        const vatPayable = await this.accounts.ensure(sql, t, SystemAccounts.vatPayable, ccy);
        lines = nonZero([
          { accountId: pending.id, amount: vendorPart },
          { accountId: revenue.id, amount: commissionPart },
          { accountId: vatPayable.id, amount: vatPart },
          { accountId: clearing.id, amount: -amount },
        ]);
        await sql.exec(
          `UPDATE payout_holds SET refunded_total = refunded_total + $2, vendor_refunded = vendor_refunded + $3, vat_refunded = vat_refunded + $4
           WHERE id = $1`,
          [hold.id, amount.toString(), vendorPart.toString(), vatPart.toString()],
        );
      }

      const { journal } = await this.ledger.post(sql, {
        tenantId: t,
        idempotencyKey: `refund:${id}:hold`,
        kind: 'refund_initiated',
        metadata: { refundId: id, orderId: order.id, stage },
        lines,
      });
      await sql.exec(`UPDATE orders SET refunded_amount = refunded_amount + $2 WHERE id = $1`, [order.id, amount.toString()]);
      return sql.one<RefundRow>(
        `INSERT INTO refunds (id, tenant_id, order_id, idempotency_key, currency, amount, stage, vendor_part, fee_part, vat_part, status, hold_journal_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending', $11) RETURNING *`,
        [id, t, order.id, idempotencyKey, ccy, amount.toString(), stage, vendorPart.toString(), feePart.toString(), vatPart.toString(), journal.id],
      );
    }, { tenantId: tenant.id });

    return refund.status === 'pending' && !refund.provider_refund_id ? this.submit(refund) : refund;
  }

  async get(tenantId: string, refundId: string): Promise<RefundRow> {
    const refund = await this.db.tenant(tenantId).maybeOne<RefundRow>(`SELECT * FROM refunds WHERE id = $1 AND tenant_id = $2`, [
      refundId,
      tenantId,
    ]);
    if (!refund) throw Errors.notFound('Refund');
    return refund;
  }

  private async submit(refund: RefundRow): Promise<RefundRow> {
    const order = await this.db.sql.one<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [refund.order_id]);
    try {
      const result = await this.provider.createRefund({
        chargeReference: order.paystack_reference,
        amount: refund.amount,
        currency: refund.currency,
      });
      // Guarded: Paystack's webhook may have settled the refund before this answer returned.
      const updated = await this.db.tx((sql) =>
        sql.maybeOne<RefundRow>(
          `UPDATE refunds SET status = 'processing', provider_refund_id = $2, updated_at = now()
           WHERE id = $1 AND status = 'pending' RETURNING *`,
          [refund.id, result.refundId],
        ),
      );
      return updated ?? (await this.db.sql.one<RefundRow>(`SELECT * FROM refunds WHERE id = $1`, [refund.id]));
    } catch (err) {
      if (err instanceof ProviderRejectedError) return this.applyOutcome(refund.id, 'failed', err.message);
      if (err instanceof ProviderUnavailableError) return this.escalate(refund, err.message);
      throw err;
    }
  }

  private async escalate(refund: RefundRow, reason: string): Promise<RefundRow> {
    return this.db.tx(async (sql) => {
      await recordReconException(sql, {
        tenantId: refund.tenant_id,
        kind: 'refund_outcome_unknown',
        reference: refund.id,
        details: { orderId: refund.order_id, amount: refund.amount, reason },
      });
      return sql.one<RefundRow>(
        `UPDATE refunds SET status = 'needs_review', failure_reason = $2, updated_at = now()
         WHERE id = $1 AND status = 'pending' RETURNING *`,
        [refund.id, reason],
      );
    });
  }

  /** Applies the provider's final answer. Safe to call repeatedly. */
  async applyOutcome(refundId: string, outcome: 'processed' | 'failed', reason?: string): Promise<RefundRow> {
    return this.db.tx(async (sql) => {
      const refund = await sql.one<RefundRow>(`SELECT * FROM refunds WHERE id = $1 FOR UPDATE`, [refundId]);
      if (!IN_FLIGHT.includes(refund.status)) return refund;
      const t = refund.tenant_id;

      if (outcome === 'processed') {
        const clearing = await this.accounts.ensure(sql, t, SystemAccounts.refundsClearing, refund.currency);
        const paystack = await this.accounts.ensure(sql, t, SystemAccounts.paystackBalance, refund.currency);
        await this.ledger.post(sql, {
          tenantId: t,
          idempotencyKey: `refund:${refund.id}:complete`,
          kind: 'refund_completed',
          metadata: { refundId: refund.id, orderId: refund.order_id },
          lines: [
            { accountId: clearing.id, amount: refund.amount },
            { accountId: paystack.id, amount: -refund.amount },
          ],
        });
        return sql.one<RefundRow>(`UPDATE refunds SET status = 'processed', updated_at = now() WHERE id = $1 RETURNING *`, [
          refund.id,
        ]);
      }

      // Failed: put the money back exactly where it came from.
      await this.ledger.reverse(sql, {
        tenantId: t,
        journalId: refund.hold_journal_id,
        idempotencyKey: `refund:${refund.id}:release`,
        kind: 'refund_failed',
        metadata: { refundId: refund.id },
      });
      await sql.exec(`UPDATE orders SET refunded_amount = refunded_amount - $2 WHERE id = $1`, [
        refund.order_id,
        refund.amount.toString(),
      ]);
      if (refund.stage === 'settled') {
        // Payouts don't release while a refund is in flight, so the hold is still pending.
        await sql.exec(
          `UPDATE payout_holds SET refunded_total = refunded_total - $2, vendor_refunded = vendor_refunded - $3, vat_refunded = vat_refunded - $4
           WHERE order_id = $1`,
          [refund.order_id, refund.amount.toString(), refund.vendor_part.toString(), refund.vat_part.toString()],
        );
      }
      return sql.one<RefundRow>(
        `UPDATE refunds SET status = 'failed', failure_reason = $2, updated_at = now() WHERE id = $1 RETURNING *`,
        [refund.id, reason ?? 'refund failed at provider'],
      );
    });
  }

  /** Asks the provider for the refund's status and applies it if final. */
  async syncFromProvider(refundId: string): Promise<RefundRow> {
    const refund = await this.db.sql.one<RefundRow>(`SELECT * FROM refunds WHERE id = $1`, [refundId]);
    if (!refund.provider_refund_id || refund.status !== 'processing') return refund;
    const remote = await this.provider.fetchRefund(refund.provider_refund_id);
    if (remote?.state === 'processed') return this.applyOutcome(refund.id, 'processed');
    if (remote?.state === 'failed') return this.applyOutcome(refund.id, 'failed', `refund ${remote.providerStatus} at provider`);
    return refund;
  }

  async syncByProviderId(providerRefundId: string): Promise<void> {
    const refund = await this.db.sql.maybeOne<RefundRow>(`SELECT * FROM refunds WHERE provider_refund_id = $1`, [
      providerRefundId,
    ]);
    if (refund) await this.syncFromProvider(refund.id);
  }

  /** Worker: poll refunds still processing; escalate ones stuck before submission. */
  async resolveStale(limit = 50): Promise<number> {
    const due = await this.db.sql.many<RefundRow>(
      `UPDATE refunds SET attempts = attempts + 1,
         next_check_at = now() + make_interval(secs => LEAST(power(2, attempts + 1), 3600))
       WHERE id IN (
         SELECT id FROM refunds
         WHERE status IN ('pending', 'processing') AND next_check_at <= now() AND created_at < now() - interval '2 minutes'
         ORDER BY next_check_at LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING *`,
      [limit],
    );
    for (const refund of due) {
      try {
        // 'pending' for 2+ minutes: the process died around the provider call,
        // so we cannot know whether Paystack received it.
        if (refund.status === 'pending') await this.escalate(refund, 'process stopped before the provider answered');
        else await this.syncFromProvider(refund.id);
      } catch (err) {
        this.logger.warn(`refund ${refund.id}: ${(err as Error).message}`);
      }
    }
    return due.length;
  }
}
