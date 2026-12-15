import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppError, Errors } from '../common/errors.js';
import type { Tenant } from '../common/http.js';
import type { Currency } from '../common/money.js';
import { AuditService } from '../audit/audit.service.js';
import { Database, type Sql } from '../db/database.js';
import { AccountsService, SystemAccounts, vendorAvailableAccount } from '../ledger/accounts.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import {
  PAYMENT_PROVIDER,
  type PaymentProvider,
  ProviderRejectedError,
  ProviderUnavailableError,
  type TransferState,
} from '../payments/provider.js';
import { recordReconException } from '../recon/exceptions.js';
import type { PayoutAccountRow, WithdrawalRow, WithdrawalStatus } from './rows.js';
import { KycService } from './kyc.service.js';
import { VendorsService } from './vendors.service.js';

const IN_FLIGHT: WithdrawalStatus[] = ['funds_held', 'transfer_pending', 'unknown'];

/**
 * Vendor payout to a bank account via a Paystack transfer.
 *
 *   funds_held ──transfer accepted──▶ transfer_pending ──success──▶ completed ──reversed──▶ reversed
 *       │                                    └──failed/reversed──▶ failed / reversed (hold released)
 *       ├──rejected (and verify finds nothing)──▶ failed (hold released)
 *       └──timeout / 5xx──▶ unknown ──verify──▶ one of the above, or resubmit if Paystack never saw it
 *
 * The withdrawal id is the Paystack transfer reference. Paystack refuses a
 * second transfer with the same reference, so resubmitting is always safe.
 * The hold is released only on a definite failure, never on a timeout.
 */
@Injectable()
export class WithdrawalsService {
  private readonly logger = new Logger(WithdrawalsService.name);

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(LedgerService) private readonly ledger: LedgerService,
    @Inject(AccountsService) private readonly accounts: AccountsService,
    @Inject(VendorsService) private readonly vendors: VendorsService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(KycService) private readonly kyc: KycService,
  ) {}

  async create(
    tenant: Tenant,
    vendorId: string,
    input: { currency: Currency; amount: bigint },
    idempotencyKey: string,
    /** Who asked, for the audit trail: user:<id>, or service for the tenant's API key. */
    actor = 'service',
  ): Promise<WithdrawalRow> {
    const withdrawal = await this.db.tx(async (sql) => {
      const existing = await sql.maybeOne<WithdrawalRow>(
        `SELECT * FROM withdrawals WHERE tenant_id = $1 AND idempotency_key = $2`,
        [tenant.id, idempotencyKey],
      );
      if (existing) return existing;
      await this.vendors.get(sql, tenant.id, vendorId);
      // One withdrawal at a time per vendor, so two can't each fit under a limit
      // they break together. Taken before the payout account, in the same order
      // a bank change takes them (no deadlock).
      await sql.one(`SELECT id FROM vendors WHERE id = $1 FOR NO KEY UPDATE`, [vendorId]);
      // FOR SHARE: the account can't be replaced while this withdrawal is being made.
      const account = await sql.maybeOne<PayoutAccountRow & { on_hold: boolean }>(
        `SELECT *, usable_from > now() AS on_hold FROM payout_accounts WHERE vendor_id = $1 AND status = 'active' FOR SHARE`,
        [vendorId],
      );
      if (!account) throw new AppError(422, 'missing_payout_destination', 'Add a bank account for payouts first');
      if (account.on_hold) {
        throw new AppError(
          409,
          'payout_account_on_hold',
          `The payout bank account was changed recently. Withdrawals to it start at ${account.usable_from.toISOString()}.`,
          { usableFrom: account.usable_from.toISOString() },
        );
      }
      // Verification level and limits (the withdrawals_limits trigger checks again).
      await this.kyc.assertCanWithdraw(sql, vendorId, input.currency, input.amount);
      const id = randomUUID();
      const available = await this.accounts.ensure(sql, tenant.id, vendorAvailableAccount(vendorId), input.currency);
      const clearing = await this.accounts.ensure(sql, tenant.id, SystemAccounts.withdrawalsClearing, input.currency);
      // Hold first: fails with insufficient_funds before anything leaves the building.
      const { journal } = await this.ledger.post(sql, {
        tenantId: tenant.id,
        idempotencyKey: `withdrawal:${id}:hold`,
        kind: 'withdrawal_initiated',
        metadata: { withdrawalId: id, vendorId },
        lines: [
          { accountId: available.id, amount: input.amount },
          { accountId: clearing.id, amount: -input.amount },
        ],
      });
      const row = await sql.one<WithdrawalRow>(
        `INSERT INTO withdrawals (id, tenant_id, vendor_id, idempotency_key, currency, amount, recipient_code, payout_account_id, status, hold_journal_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'funds_held', $9) RETURNING *`,
        [id, tenant.id, vendorId, idempotencyKey, input.currency, input.amount.toString(), account.recipient_code, account.id, journal.id],
      );
      await this.audit.record(sql, {
        tenantId: tenant.id,
        actor,
        action: 'withdrawal.requested',
        target: { type: 'withdrawal', id },
        details: { vendorId, currency: input.currency, amount: input.amount, payoutAccountId: account.id, recipient: account.recipient_code },
      });
      return row;
    }, { tenantId: tenant.id });
    return withdrawal.status === 'funds_held' ? this.submit(withdrawal) : withdrawal;
  }

  async get(tenantId: string, id: string): Promise<WithdrawalRow> {
    const w = await this.db.tenant(tenantId).maybeOne<WithdrawalRow>(`SELECT * FROM withdrawals WHERE id = $1 AND tenant_id = $2`, [
      id,
      tenantId,
    ]);
    if (!w) throw Errors.notFound('Withdrawal');
    return w;
  }

  private async submit(w: WithdrawalRow): Promise<WithdrawalRow> {
    try {
      const transfer = await this.provider.initiateTransfer({
        reference: w.id,
        amount: w.amount,
        currency: w.currency,
        recipient: w.recipient_code,
        reason: `Payout ${w.id}`,
      });
      const updated = await this.db.tx((sql) =>
        sql.maybeOne<WithdrawalRow>(
          `UPDATE withdrawals SET status = 'transfer_pending', provider_transfer_code = $2, updated_at = now()
           WHERE id = $1 AND status IN ('funds_held', 'unknown') RETURNING *`,
          [w.id, transfer.transferCode],
        ),
      );
      if (transfer.state === 'succeeded' || transfer.state === 'failed') return this.applyOutcome(w.id, transfer.state);
      return updated ?? this.reload(w.id);
    } catch (err) {
      if (err instanceof ProviderRejectedError) {
        // A rejection can mean "duplicate reference", i.e. the transfer exists.
        // Ask the provider before giving the money back.
        const remote = await this.provider.verifyTransfer(w.id).catch(() => undefined);
        if (remote === null) return this.applyOutcome(w.id, 'failed', err.message);
        return this.markUnknown(w.id, err.message);
      }
      if (err instanceof ProviderUnavailableError) return this.markUnknown(w.id, err.message);
      throw err;
    }
  }

  private async markUnknown(id: string, reason: string): Promise<WithdrawalRow> {
    this.logger.warn(`withdrawal ${id} outcome unknown: ${reason}`);
    return (
      (await this.db.tx((sql) =>
        sql.maybeOne<WithdrawalRow>(
          `UPDATE withdrawals SET status = 'unknown', failure_reason = $2, updated_at = now()
           WHERE id = $1 AND status IN ('funds_held', 'transfer_pending', 'unknown') RETURNING *`,
          [id, reason],
        ),
      )) ?? this.reload(id)
    );
  }

  /** Applies a definite outcome. Every transition is idempotent and guarded by a row lock. */
  async applyOutcome(id: string, outcome: Exclude<TransferState, 'pending'>, reason?: string): Promise<WithdrawalRow> {
    return this.db.tx(async (sql) => {
      const w = await sql.one<WithdrawalRow>(`SELECT * FROM withdrawals WHERE id = $1 FOR UPDATE`, [id]);
      const t = w.tenant_id;
      const inFlight = IN_FLIGHT.includes(w.status);
      const account = (spec: Parameters<AccountsService['ensure']>[2]) => this.accounts.ensure(sql, t, spec, w.currency);

      if (outcome === 'succeeded' && inFlight) {
        const clearing = await account(SystemAccounts.withdrawalsClearing);
        const paystack = await account(SystemAccounts.paystackBalance);
        await this.ledger.post(sql, {
          tenantId: t,
          idempotencyKey: `withdrawal:${id}:complete`,
          kind: 'withdrawal_completed',
          metadata: { withdrawalId: id },
          lines: [
            { accountId: clearing.id, amount: w.amount },
            { accountId: paystack.id, amount: -w.amount },
          ],
        });
        return this.setStatus(sql, id, 'completed', null);
      }

      if ((outcome === 'failed' || outcome === 'reversed') && inFlight) {
        await this.ledger.reverse(sql, {
          tenantId: t,
          journalId: w.hold_journal_id,
          idempotencyKey: `withdrawal:${id}:release`,
          kind: 'withdrawal_failed',
          metadata: { withdrawalId: id, outcome },
        });
        return this.setStatus(sql, id, outcome, reason ?? `transfer ${outcome}`);
      }

      if (outcome === 'reversed' && w.status === 'completed') {
        // The bank sent the money back after a successful transfer.
        const paystack = await account(SystemAccounts.paystackBalance);
        const available = await account(vendorAvailableAccount(w.vendor_id));
        await this.ledger.post(sql, {
          tenantId: t,
          idempotencyKey: `withdrawal:${id}:reversal`,
          kind: 'withdrawal_reversed',
          metadata: { withdrawalId: id },
          lines: [
            { accountId: paystack.id, amount: w.amount },
            { accountId: available.id, amount: -w.amount },
          ],
        });
        return this.setStatus(sql, id, 'reversed', reason ?? 'transfer reversed after success');
      }

      return w; // already in a final state that this outcome doesn't change
    });
  }

  /** Reconciles one withdrawal with the provider's view of its transfer. */
  async syncFromProvider(id: string): Promise<WithdrawalRow | null> {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    const w = isUuid ? await this.db.sql.maybeOne<WithdrawalRow>(`SELECT * FROM withdrawals WHERE id = $1`, [id]) : null;
    if (!w) {
      await recordReconException(this.db.sql, { tenantId: null, kind: 'unknown_transfer_reference', reference: id });
      return null;
    }
    if (!IN_FLIGHT.includes(w.status) && w.status !== 'completed') return w;
    const remote = await this.provider.verifyTransfer(w.id);
    if (remote === null) {
      // The provider never received it. Resubmitting with the same reference is safe.
      return w.status === 'unknown' || w.status === 'funds_held' ? this.submit(w) : w;
    }
    if (remote.state !== 'pending') return this.applyOutcome(w.id, remote.state);
    return w; // pending / otp / processing: check again later
  }

  /** Worker: re-checks in-flight withdrawals with exponential backoff. */
  async resolveStale(limit = 50): Promise<number> {
    const due = await this.db.sql.many<WithdrawalRow>(
      `UPDATE withdrawals SET attempts = attempts + 1,
         next_check_at = now() + make_interval(secs => LEAST(power(2, attempts + 1), 3600))
       WHERE id IN (
         SELECT id FROM withdrawals
         WHERE status IN ('funds_held', 'transfer_pending', 'unknown') AND next_check_at <= now()
           AND created_at < now() - interval '30 seconds'
         ORDER BY next_check_at LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING *`,
      [limit],
    );
    for (const w of due) {
      await this.syncFromProvider(w.id).catch((err: Error) => this.logger.warn(`withdrawal ${w.id}: ${err.message}`));
    }
    return due.length;
  }

  private reload(id: string): Promise<WithdrawalRow> {
    return this.db.sql.one<WithdrawalRow>(`SELECT * FROM withdrawals WHERE id = $1`, [id]);
  }

  private setStatus(sql: Sql, id: string, status: WithdrawalStatus, reason: string | null) {
    return sql.one<WithdrawalRow>(
      `UPDATE withdrawals SET status = $2, failure_reason = COALESCE($3, failure_reason), updated_at = now() WHERE id = $1 RETURNING *`,
      [id, status, reason],
    );
  }
}
