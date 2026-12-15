import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { AppError, Errors } from '../common/errors.js';
import type { Tenant } from '../common/http.js';
import { splitPlatformPart, splitRefund } from '../common/money.js';
import { Database, type Sql } from '../db/database.js';
import {
  AccountsService,
  disputeAccount,
  escrowAccount,
  SystemAccounts,
  vendorAvailableAccount,
  vendorPendingAccount,
  vendorReceivableAccount,
} from '../ledger/accounts.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import type { PostingLine } from '../ledger/ledger.types.js';
import {
  PAYMENT_PROVIDER,
  type PaymentProvider,
  type ProviderDispute,
  ProviderRejectedError,
  ProviderUnavailableError,
} from '../payments/provider.js';
import { recordReconException } from '../recon/exceptions.js';
import { nonZero } from './orders.service.js';
import type { DisputeEvidenceInput, DisputeRow, DisputeStatus, OrderRow, PayoutHoldRow } from './rows.js';

/**
 * Chargebacks (docs/DESIGN.md §30). The buyer's bank disputes a card payment;
 * Paystack tells us by webhook and the bank decides weeks later.
 *
 *   open ──bank finds for the merchant──▶ won   (everything goes back)
 *     └───bank finds for the buyer────▶ lost  (the buyer is paid from our Paystack balance)
 *
 * The disputed amount is set aside the moment the dispute opens, in
 * dispute:<id>, so nobody can withdraw it meanwhile. Who bears it follows the
 * sale's stage: unsettled, it comes out of escrow; settled, it's split like a
 * refund between the vendor's share and the marketplace's commission and VAT.
 * The vendor's part comes from their pending share while the payout hold
 * stands, from their available balance after; what that can't cover is booked
 * as a debt (vendor:<id>:receivable) that their next released sales repay.
 *
 * The vendor can add evidence; staff answer Paystack (accept or contest).
 */
@Injectable()
export class DisputesService {
  private readonly logger = new Logger(DisputesService.name);

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(LedgerService) private readonly ledger: LedgerService,
    @Inject(AccountsService) private readonly accounts: AccountsService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Webhook worker: applies the provider's view of a dispute. The webhook is
   * only a hint; this asks the provider, so redeliveries and events arriving
   * out of order are harmless.
   */
  async syncFromProvider(providerDisputeId: string): Promise<void> {
    const remote = await this.provider.fetchDispute(providerDisputeId);
    if (!remote) throw new Error(`dispute ${providerDisputeId} not found at the provider`);
    let dispute = await this.db.sql.maybeOne<DisputeRow>(`SELECT * FROM disputes WHERE provider_dispute_id = $1`, [providerDisputeId]);
    if (!dispute) {
      dispute = await this.open(remote);
      if (!dispute) return;
    }
    if (dispute.status === 'open' && remote.state !== 'open') {
      await this.close(dispute.id, remote.state, remote.providerStatus);
    } else if (dispute.status === 'open' && dispute.provider_status !== remote.providerStatus) {
      await this.db.tenant(dispute.tenant_id).exec(
        `UPDATE disputes SET provider_status = $2, due_at = COALESCE($3, due_at), updated_at = now() WHERE id = $1`,
        [dispute.id, remote.providerStatus, remote.dueAt],
      );
    }
  }

  /** Sets the money aside. null when the dispute can't be attached to a paid order (a person looks). */
  private async open(remote: ProviderDispute): Promise<DisputeRow | null> {
    const found = await this.db.sql.maybeOne<OrderRow>(`SELECT * FROM orders WHERE paystack_reference = $1`, [remote.chargeReference]);
    const problem = (kind: string, details: Record<string, unknown> = {}) =>
      recordReconException(this.db.sql, {
        tenantId: found?.tenant_id ?? null,
        kind,
        reference: remote.disputeId,
        details: { charge: remote.chargeReference, amount: remote.amount, currency: remote.currency, ...details },
      }).then(() => null);
    if (!found) return problem('dispute_unknown_charge');

    const result = await this.db.tx(async (sql) => {
      const order = await sql.one<OrderRow>(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [found.id]);
      const again = await sql.maybeOne<DisputeRow>(`SELECT * FROM disputes WHERE provider_dispute_id = $1`, [remote.disputeId]);
      if (again) return again;
      if (order.status === 'awaiting_payment') return 'dispute_on_unpaid_order' as const;
      if (order.currency !== remote.currency) return 'dispute_currency_mismatch' as const;
      const other = await sql.maybeOne(`SELECT 1 FROM disputes WHERE order_id = $1 AND status = 'open'`, [order.id]);
      if (other) return 'dispute_already_open' as const;
      const disputable = order.amount - order.refunded_amount - order.disputed_amount;
      // More than is left (part was refunded already): hold what there is; a person checks the rest.
      const amount = remote.amount < disputable ? remote.amount : disputable;
      if (amount <= 0n) return 'dispute_nothing_to_hold' as const;
      const dispute = await this.hold(sql, order, remote, amount);
      if (amount < remote.amount) {
        await recordReconException(sql, {
          tenantId: order.tenant_id,
          kind: 'dispute_exceeds_order',
          reference: remote.disputeId,
          details: { orderId: order.id, claimed: remote.amount, held: amount },
        });
      }
      return dispute;
    }, { tenantId: found.tenant_id });
    return typeof result === 'string' ? problem(result, { orderId: found.id }) : result;
  }

  private async hold(sql: Sql, order: OrderRow, remote: ProviderDispute, amount: bigint): Promise<DisputeRow> {
    const id = randomUUID();
    const t = order.tenant_id;
    const ccy = order.currency;
    const held = await this.accounts.ensure(sql, t, disputeAccount(id), ccy);
    let stage: DisputeRow['stage'];
    let vendorPart = 0n;
    let commissionPart = 0n;
    let vatPart = 0n;
    let debt = 0n;
    let lines: PostingLine[];

    if (order.status === 'paid') {
      stage = 'escrow';
      const escrow = await this.accounts.ensure(sql, t, escrowAccount(order.id), ccy);
      lines = [
        { accountId: escrow.id, amount },
        { accountId: held.id, amount: -amount },
      ];
    } else {
      // Settled: divided exactly as a refund of this amount would be. The hold's
      // "refunded" columns count money returned to the buyer either way.
      const hold = await sql.one<PayoutHoldRow>(`SELECT * FROM payout_holds WHERE order_id = $1 FOR UPDATE`, [order.id]);
      let feePart: bigint;
      ({ vendorPart, feePart } = splitRefund({
        amount,
        settledAmount: hold.settled_amount,
        commissionAmount: hold.commission_amount + hold.vat_amount,
        refundedTotal: hold.refunded_total,
        vendorRefunded: hold.vendor_refunded,
      }));
      ({ commissionPart, vatPart } = splitPlatformPart({
        feePart,
        feeRefundedBefore: hold.refunded_total - hold.vendor_refunded,
        commission: hold.commission_amount,
        vat: hold.vat_amount,
        vatRefunded: hold.vat_refunded,
      }));
      const revenue = await this.accounts.ensure(sql, t, SystemAccounts.commission, ccy);
      const vatPayable = await this.accounts.ensure(sql, t, SystemAccounts.vatPayable, ccy);
      lines = [
        { accountId: revenue.id, amount: commissionPart },
        { accountId: vatPayable.id, amount: vatPart },
        { accountId: held.id, amount: -amount },
      ];
      if (hold.status === 'pending') {
        stage = 'pending';
        const pending = await this.accounts.ensure(sql, t, vendorPendingAccount(order.vendor_id), ccy);
        lines.push({ accountId: pending.id, amount: vendorPart });
      } else {
        // Paid out of the refund window already: from what the vendor has now,
        // and the rest as a debt.
        stage = 'available';
        const available = await this.accounts.ensure(sql, t, vendorAvailableAccount(order.vendor_id), ccy);
        const { balance } = await sql.one<{ balance: bigint }>(`SELECT balance FROM account_balances WHERE account_id = $1 FOR UPDATE`, [available.id]);
        const fromAvailable = balance <= 0n ? 0n : balance < vendorPart ? balance : vendorPart;
        debt = vendorPart - fromAvailable;
        lines.push({ accountId: available.id, amount: fromAvailable });
        if (debt > 0n) {
          const receivable = await this.accounts.ensure(sql, t, vendorReceivableAccount(order.vendor_id), ccy);
          lines.push({ accountId: receivable.id, amount: debt });
        }
      }
      await sql.exec(
        `UPDATE payout_holds SET refunded_total = refunded_total + $2, vendor_refunded = vendor_refunded + $3, vat_refunded = vat_refunded + $4
         WHERE id = $1`,
        [hold.id, amount.toString(), vendorPart.toString(), vatPart.toString()],
      );
    }

    const { journal } = await this.ledger.post(sql, {
      tenantId: t,
      idempotencyKey: `dispute:${id}:hold`,
      kind: 'dispute_opened',
      metadata: { disputeId: id, orderId: order.id, stage },
      lines: nonZero(lines),
    });
    await sql.exec(`UPDATE orders SET disputed_amount = disputed_amount + $2 WHERE id = $1`, [order.id, amount.toString()]);
    const dispute = await sql.one<DisputeRow>(
      `INSERT INTO disputes (id, tenant_id, order_id, vendor_id, provider_dispute_id, currency, claimed_amount, amount, stage,
                             vendor_part, commission_part, vat_part, debt, status, reason, provider_status, due_at, hold_journal_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'open', $14, $15, $16, $17) RETURNING *`,
      [
        id, t, order.id, order.vendor_id, remote.disputeId, ccy, remote.amount.toString(), amount.toString(), stage,
        vendorPart.toString(), commissionPart.toString(), vatPart.toString(), debt.toString(),
        remote.reason, remote.providerStatus, remote.dueAt, journal.id,
      ],
    );
    await this.notify(sql, dispute, 'opened');
    this.logger.log(`dispute ${dispute.id} opened on order ${order.id}: ${amount} ${ccy} held (${stage})`);
    return dispute;
  }

  /** The bank has decided. Safe to call repeatedly. */
  private async close(disputeId: string, outcome: 'won' | 'lost', providerStatus: string): Promise<void> {
    await this.db.tx(async (sql) => {
      const d = await sql.one<DisputeRow>(`SELECT * FROM disputes WHERE id = $1 FOR UPDATE`, [disputeId]);
      if (d.status !== 'open') return;
      const t = d.tenant_id;
      const ccy = d.currency;
      let journalId: string;

      if (outcome === 'lost') {
        // The buyer is paid back, from the marketplace's Paystack balance.
        const held = await this.accounts.ensure(sql, t, disputeAccount(d.id), ccy);
        const paystack = await this.accounts.ensure(sql, t, SystemAccounts.paystackBalance, ccy);
        ({ journal: { id: journalId } } = await this.ledger.post(sql, {
          tenantId: t,
          idempotencyKey: `dispute:${d.id}:lost`,
          kind: 'dispute_lost',
          metadata: { disputeId: d.id, orderId: d.order_id },
          lines: [
            { accountId: held.id, amount: d.amount },
            { accountId: paystack.id, amount: -d.amount },
          ],
        }));
      } else {
        journalId = await this.giveBack(sql, d);
        await sql.exec(`UPDATE orders SET disputed_amount = disputed_amount - $2 WHERE id = $1`, [d.order_id, d.amount.toString()]);
        if (d.stage !== 'escrow') {
          await sql.exec(
            `UPDATE payout_holds SET refunded_total = refunded_total - $2, vendor_refunded = vendor_refunded - $3, vat_refunded = vat_refunded - $4
             WHERE order_id = $1`,
            [d.order_id, d.amount.toString(), d.vendor_part.toString(), d.vat_part.toString()],
          );
        }
      }
      const closed = await sql.one<DisputeRow>(
        `UPDATE disputes SET status = $2, provider_status = $3, close_journal_id = $4, resolved_at = now(), updated_at = now()
         WHERE id = $1 RETURNING *`,
        [d.id, outcome satisfies DisputeStatus, providerStatus, journalId],
      );
      await this.notify(sql, closed, outcome);
    }, { tenantId: await this.tenantOf(disputeId) });
    this.logger.log(`dispute ${disputeId} ${outcome}`);
  }

  /**
   * Won: the money goes back where it came from. Escrow and the pending share
   * are restored exactly (the order can't settle, nor the hold release, while a
   * dispute is open). Taken from the available balance, it returns there,
   * after paying off whatever the vendor still owes.
   */
  private async giveBack(sql: Sql, d: DisputeRow): Promise<string> {
    if (d.stage !== 'available') {
      const { journal } = await this.ledger.reverse(sql, {
        tenantId: d.tenant_id,
        journalId: d.hold_journal_id,
        idempotencyKey: `dispute:${d.id}:won`,
        kind: 'dispute_won',
        metadata: { disputeId: d.id, orderId: d.order_id },
      });
      return journal.id;
    }
    const t = d.tenant_id;
    const ccy = d.currency;
    const held = await this.accounts.ensure(sql, t, disputeAccount(d.id), ccy);
    const revenue = await this.accounts.ensure(sql, t, SystemAccounts.commission, ccy);
    const vatPayable = await this.accounts.ensure(sql, t, SystemAccounts.vatPayable, ccy);
    const available = await this.accounts.ensure(sql, t, vendorAvailableAccount(d.vendor_id), ccy);
    const receivable = await this.accounts.findByCode(sql, t, vendorReceivableAccount(d.vendor_id).code, ccy);
    const owed = receivable ? await this.lockedBalance(sql, receivable.id) : 0n;
    const repay = owed < d.vendor_part ? owed : d.vendor_part;
    const { journal } = await this.ledger.post(sql, {
      tenantId: t,
      idempotencyKey: `dispute:${d.id}:won`,
      kind: 'dispute_won',
      metadata: { disputeId: d.id, orderId: d.order_id, debtRepaid: repay.toString() },
      lines: nonZero([
        { accountId: held.id, amount: d.amount },
        { accountId: revenue.id, amount: -d.commission_part },
        { accountId: vatPayable.id, amount: -d.vat_part },
        { accountId: available.id, amount: -(d.vendor_part - repay) },
        ...(receivable ? [{ accountId: receivable.id, amount: -repay }] : []),
      ]),
    });
    return journal.id;
  }

  private async lockedBalance(sql: Sql, accountId: string): Promise<bigint> {
    const row = await sql.one<{ balance: bigint }>(`SELECT balance FROM account_balances WHERE account_id = $1 FOR UPDATE`, [accountId]);
    return row.balance;
  }

  private async tenantOf(disputeId: string): Promise<string> {
    const row = await this.db.sql.one<{ tenant_id: string }>(`SELECT tenant_id FROM disputes WHERE id = $1`, [disputeId]);
    return row.tenant_id;
  }

  private notify(sql: Sql, d: DisputeRow, event: 'opened' | 'won' | 'lost' | 'answered') {
    return sql.exec(`INSERT INTO outbox (tenant_id, topic, payload) VALUES ($1, 'vendor.dispute', $2)`, [
      d.tenant_id,
      { vendorId: d.vendor_id, disputeId: d.id, event },
    ]);
  }

  // ---- Reading -----------------------------------------------------------------------

  async list(tenantId: string, opts: { vendorId?: string; status?: DisputeStatus; limit?: number } = {}): Promise<DisputeRow[]> {
    return this.db.tenant(tenantId).many<DisputeRow>(
      `SELECT * FROM disputes WHERE tenant_id = $1 AND ($2::uuid IS NULL OR vendor_id = $2) AND ($3::text IS NULL OR status = $3)
       ORDER BY (status = 'open') DESC, created_at DESC LIMIT $4`,
      [tenantId, opts.vendorId ?? null, opts.status ?? null, Math.min(Math.max(opts.limit ?? 50, 1), 200)],
    );
  }

  async get(tenantId: string, disputeId: string, opts: { vendorId?: string } = {}): Promise<DisputeRow> {
    const d = await this.db.tenant(tenantId).maybeOne<DisputeRow>(
      `SELECT * FROM disputes WHERE id = $1 AND tenant_id = $2 AND ($3::uuid IS NULL OR vendor_id = $3)`,
      [disputeId, tenantId, opts.vendorId ?? null],
    );
    if (!d) throw Errors.notFound('Dispute');
    return d;
  }

  // ---- Answering ---------------------------------------------------------------------

  /** The vendor's account of the sale. They can revise it until staff answer. */
  async submitEvidence(tenant: Tenant, actor: { userId: string; vendorId: string }, disputeId: string, evidence: DisputeEvidenceInput): Promise<DisputeRow> {
    return this.db.tx(async (sql) => {
      const d = await sql.maybeOne<DisputeRow>(`SELECT * FROM disputes WHERE id = $1 AND vendor_id = $2 FOR UPDATE`, [disputeId, actor.vendorId]);
      if (!d) throw Errors.notFound('Dispute');
      if (d.status !== 'open') throw Errors.invalidState('dispute_closed', 'This dispute has been decided');
      if (d.response) throw Errors.invalidState('dispute_answered', 'The marketplace has already answered this dispute');
      const updated = await sql.one<DisputeRow>(
        `UPDATE disputes SET evidence = $2, evidence_by = $3, evidence_at = now(), updated_at = now() WHERE id = $1 RETURNING *`,
        [d.id, evidence, `user:${actor.userId}`],
      );
      await this.audit.record(sql, {
        tenantId: tenant.id,
        actor: `user:${actor.userId}`,
        action: 'dispute.evidence_submitted',
        target: { type: 'dispute', id: d.id },
        details: { revised: d.evidence !== null },
      });
      return updated;
    }, { tenantId: tenant.id });
  }

  /**
   * Staff answer Paystack: accept (the buyer is refunded and the dispute is
   * lost) or contest with the vendor's evidence. The provider call happens
   * outside any transaction; the answer is recorded after it succeeds.
   */
  async respond(tenant: Tenant, userId: string, disputeId: string, decision: 'accept' | 'contest', message: string): Promise<DisputeRow> {
    const d = await this.get(tenant.id, disputeId);
    if (d.status !== 'open') throw Errors.invalidState('dispute_closed', 'This dispute has been decided');
    if (d.response) throw Errors.invalidState('dispute_answered', 'This dispute has already been answered');
    if (decision === 'contest' && !d.evidence) {
      throw Errors.invalidState('evidence_required', 'The vendor has not given evidence to contest this dispute with');
    }
    let remote: ProviderDispute;
    try {
      remote = await this.provider.respondToDispute({
        disputeId: d.provider_dispute_id,
        decision,
        amount: d.amount,
        evidence: decision === 'contest' ? d.evidence : null,
        message,
      });
    } catch (err) {
      if (err instanceof ProviderRejectedError) throw new AppError(422, 'provider_rejected', err.message);
      if (err instanceof ProviderUnavailableError) throw Errors.providerUnavailable();
      throw err;
    }
    await this.db.tx(async (sql) => {
      const answered = await sql.maybeOne<DisputeRow>(
        `UPDATE disputes SET response = $2, responded_by = $3, responded_at = now(), provider_status = $4, updated_at = now()
         WHERE id = $1 AND response IS NULL RETURNING *`,
        [d.id, decision === 'accept' ? 'accepted' : 'contested', `user:${userId}`, remote.providerStatus],
      );
      if (!answered) return;
      await this.audit.record(sql, {
        tenantId: tenant.id,
        actor: `user:${userId}`,
        action: decision === 'accept' ? 'dispute.accepted' : 'dispute.contested',
        target: { type: 'dispute', id: d.id },
        details: { orderId: d.order_id, amount: d.amount.toString(), message },
      });
      if (decision === 'contest') await this.notify(sql, answered, 'answered');
    }, { tenantId: tenant.id });
    if (remote.state !== 'open') await this.close(d.id, remote.state, remote.providerStatus);
    return this.get(tenant.id, d.id);
  }
}
