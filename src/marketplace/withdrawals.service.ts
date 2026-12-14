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
  PAYSTACK_CLIENT,
  type PaystackClient,
  ProviderRejectedError,
  ProviderUnavailableError,
} from '../payments/paystack.types.js';
import { recordReconException } from '../recon/exceptions.js';
import type { WithdrawalRow, WithdrawalStatus } from './rows.js';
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
    @Inject(PAYSTACK_CLIENT) private readonly paystack: PaystackClient,
    @Inject(AuditService) private readonly audit: AuditService,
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
      const vendor = await this.vendors.get(sql, tenant.id, vendorId);
      if (!vendor.paystack_recipient_code) {
        throw new AppError(422, 'missing_payout_destination', 'Vendor has no Paystack transfer recipient');
      }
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
        `INSERT INTO withdrawals (id, tenant_id, vendor_id, idempotency_key, currency, amount, recipient_code, status, hold_journal_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'funds_held', $8) RETURNING *`,
        [id, tenant.id, vendorId, idempotencyKey, input.currency, input.amount.toString(), vendor.paystack_recipient_code, journal.id],
      );
      await this.audit.record(sql, {
        tenantId: tenant.id,
        actor,
        action: 'withdrawal.requested',
        target: { type: 'withdrawal', id },
        details: { vendorId, currency: input.currency, amount: input.amount, recipient: vendor.paystack_recipient_code },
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
      const transfer = await this.paystack.initiateTransfer({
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
      if (transfer.status === 'success' || transfer.status === 'failed') return this.applyOutcome(w.id, transfer.status);
      return updated ?? this.reload(w.id);
    } catch (err) {
      if (err instanceof ProviderRejectedError) {
        // A rejection can mean "duplicate reference", i.e. the transfer exists.
        // Ask the provider before giving the money back.
        const remote = await this.paystack.verifyTransfer(w.id).catch(() => undefined);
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
  async applyOutcome(id: string, outcome: 'success' | 'failed' | 'reversed', reason?: string): Promise<WithdrawalRow> {
    return this.db.tx(async (sql) => {
      const w = await sql.one<WithdrawalRow>(`SELECT * FROM withdrawals WHERE id = $1 FOR UPDATE`, [id]);
      const t = w.tenant_id;
      const inFlight = IN_FLIGHT.includes(w.status);
      const account = (spec: Parameters<AccountsService['ensure']>[2]) => this.accounts.ensure(sql, t, spec, w.currency);

      if (outcome === 'success' && inFlight) {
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

  /** Reconciles one withdrawal with Paystack's view of its transfer. */
  async syncFromProvider(id: string): Promise<WithdrawalRow | null> {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
    const w = isUuid ? await this.db.sql.maybeOne<WithdrawalRow>(`SELECT * FROM withdrawals WHERE id = $1`, [id]) : null;
    if (!w) {
      await recordReconException(this.db.sql, { tenantId: null, kind: 'unknown_transfer_reference', reference: id });
      return null;
    }
    if (!IN_FLIGHT.includes(w.status) && w.status !== 'completed') return w;
    const remote = await this.paystack.verifyTransfer(w.id);
    if (remote === null) {
      // Paystack never received it. Resubmitting with the same reference is safe.
      return w.status === 'unknown' || w.status === 'funds_held' ? this.submit(w) : w;
    }
    if (remote.status === 'success' || remote.status === 'failed' || remote.status === 'reversed') {
      return this.applyOutcome(w.id, remote.status);
    }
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
