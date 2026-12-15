import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { AppError, Errors } from '../common/errors.js';
import type { Tenant } from '../common/http.js';
import { Database, type Sql } from '../db/database.js';
import { AccountsService, SystemAccounts, vendorAvailableAccount } from '../ledger/accounts.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { KycService, TIER_NAMES } from './kyc.service.js';
import type { AdjustmentPayload, ApprovalRow, KycChangePayload } from './rows.js';
import { VendorsService } from './vendors.service.js';

/** How long a request waits for a second person before it lapses. */
export const APPROVAL_TTL_HOURS = 24;

const actor = (userId: string) => `user:${userId}`;

/**
 * Maker-checker for manual balance adjustments: one staff member asks, another
 * approves, and only the approval moves money, in the same transaction as the
 * status change and its audit event. The database backs the rules up: the
 * four_eyes constraint refuses an approval by the requester, and the request's
 * lifecycle is a state machine (pending → approved | rejected | expired).
 */
@Injectable()
export class ApprovalsService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(LedgerService) private readonly ledger: LedgerService,
    @Inject(AccountsService) private readonly accounts: AccountsService,
    @Inject(VendorsService) private readonly vendors: VendorsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(KycService) private readonly kyc: KycService,
  ) {}

  requestAdjustment(tenant: Tenant, userId: string, input: AdjustmentPayload, memo: string, idempotencyKey: string): Promise<ApprovalRow> {
    return this.request(tenant, userId, 'vendor_adjustment', input, memo, idempotencyKey);
  }

  /** A change of verification level: like an adjustment, it takes a second person. */
  async requestKycChange(tenant: Tenant, userId: string, input: KycChangePayload, memo: string, idempotencyKey: string): Promise<ApprovalRow> {
    const vendor = await this.vendors.get(this.db.tenant(tenant.id), tenant.id, input.vendorId);
    if (vendor.kyc_tier === input.tier) throw Errors.invalidState('kyc_tier_unchanged', `This vendor is already at level ${input.tier}`);
    return this.request(tenant, userId, 'kyc_tier_change', input, memo, idempotencyKey);
  }

  private async request(
    tenant: Tenant,
    userId: string,
    kind: ApprovalRow['kind'],
    input: AdjustmentPayload | KycChangePayload,
    memo: string,
    idempotencyKey: string,
  ): Promise<ApprovalRow> {
    return this.db.tx(async (sql) => {
      await this.vendors.get(sql, tenant.id, input.vendorId);
      const row = await sql.one<ApprovalRow>(
        `INSERT INTO approval_requests (id, tenant_id, kind, payload, memo, status, requested_by, expires_at, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, 'pending', $6, now() + make_interval(hours => $7), $8) RETURNING *`,
        [randomUUID(), tenant.id, kind, JSON.stringify(input), memo, userId, APPROVAL_TTL_HOURS, idempotencyKey],
      );
      await this.audit.record(sql, {
        tenantId: tenant.id,
        actor: actor(userId),
        action: 'approval.requested',
        target: { type: 'approval_request', id: row.id },
        details: { kind: row.kind, ...input, memo },
      });
      return row;
    }, { tenantId: tenant.id });
  }

  async list(tenantId: string, status?: ApprovalRow['status']): Promise<ApprovalRow[]> {
    return this.db.tenant(tenantId).many<ApprovalRow>(
      `SELECT * FROM approval_requests WHERE tenant_id = $1 AND ($2::text IS NULL OR status = $2)
       ORDER BY requested_at DESC LIMIT 200`,
      [tenantId, status ?? null],
    );
  }

  async approve(tenant: Tenant, userId: string, id: string, note?: string): Promise<ApprovalRow> {
    const outcome = await this.db.tx(async (sql) => {
      const req = await this.lockPending(sql, tenant.id, id);
      if (req.expired) return { expired: await this.expire(sql, req) };
      if (req.requested_by === userId) {
        throw new AppError(403, 'four_eyes', 'Someone other than the requester has to approve this');
      }
      let journalId: string | null = null;
      if (req.kind === 'vendor_adjustment') {
        journalId = await this.postAdjustment(sql, tenant, req.id, req.payload, req.memo, req.requested_by, userId);
      } else {
        const p = req.payload;
        await this.kyc.setTier(sql, tenant.id, p.vendorId, p.tier, actor(userId), `Approval ${req.id}: ${req.memo} (${TIER_NAMES[p.tier]})`);
      }
      const row = await sql.one<ApprovalRow>(
        `UPDATE approval_requests SET status = 'approved', decided_by = $2, decided_at = now(), decision_note = $3, journal_id = $4
         WHERE id = $1 RETURNING *`,
        [req.id, userId, note ?? null, journalId],
      );
      await this.audit.record(sql, {
        tenantId: tenant.id,
        actor: actor(userId),
        action: 'approval.approved',
        target: { type: 'approval_request', id: req.id },
        details: { journalId, note: note ?? null },
      });
      return { row };
    }, { tenantId: tenant.id });
    // Thrown after the commit, so the lapse is recorded.
    if ('expired' in outcome) throw Errors.invalidState('approval_expired', 'This request expired before anyone approved it');
    return outcome.row;
  }

  /** An approved adjustment: one journal between the vendor's wallet and the adjustments account. */
  private async postAdjustment(sql: Sql, tenant: Tenant, approvalId: string, p: AdjustmentPayload, memo: string, requestedBy: string, userId: string) {
    const amount = BigInt(p.amount);
    const wallet = await this.accounts.ensure(sql, tenant.id, vendorAvailableAccount(p.vendorId), p.currency);
    const adjustments = await this.accounts.ensure(sql, tenant.id, SystemAccounts.adjustments, p.currency);
    // Debits are positive. A credit to the vendor is a debit to the adjustments expense.
    const vendorSide = p.direction === 'credit' ? -amount : amount;
    const { journal } = await this.ledger.post(sql, {
      tenantId: tenant.id,
      idempotencyKey: `approval:${approvalId}`,
      kind: 'manual_adjustment',
      metadata: { approvalId, memo, requestedBy, approvedBy: userId },
      lines: [
        { accountId: wallet.id, amount: vendorSide },
        { accountId: adjustments.id, amount: -vendorSide },
      ],
    });
    return journal.id;
  }

  async reject(tenant: Tenant, userId: string, id: string, note?: string): Promise<ApprovalRow> {
    const outcome = await this.db.tx(async (sql) => {
      const req = await this.lockPending(sql, tenant.id, id);
      if (req.expired) return { expired: await this.expire(sql, req) };
      const row = await sql.one<ApprovalRow>(
        `UPDATE approval_requests SET status = 'rejected', decided_by = $2, decided_at = now(), decision_note = $3 WHERE id = $1 RETURNING *`,
        [req.id, userId, note ?? null],
      );
      await this.audit.record(sql, {
        tenantId: tenant.id,
        actor: actor(userId),
        // The requester can withdraw their own request; anyone else rejects it.
        action: req.requested_by === userId ? 'approval.withdrawn' : 'approval.rejected',
        target: { type: 'approval_request', id: req.id },
        details: { note: note ?? null },
      });
      return { row };
    }, { tenantId: tenant.id });
    if ('expired' in outcome) throw Errors.invalidState('approval_expired', 'This request has already expired');
    return outcome.row;
  }

  /** Worker: lapses requests nobody decided in time. Across tenants, so not tenant-scoped. */
  async expireDue(limit = 100): Promise<number> {
    return this.db.tx(async (sql) => {
      const due = await sql.many<ApprovalRow>(
        `SELECT * FROM approval_requests WHERE status = 'pending' AND expires_at < now()
         ORDER BY expires_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [limit],
      );
      for (const req of due) await this.expire(sql, req);
      return due.length;
    });
  }

  private async lockPending(sql: Sql, tenantId: string, id: string) {
    const req = await sql.maybeOne<ApprovalRow & { expired: boolean }>(
      `SELECT *, expires_at < now() AS expired FROM approval_requests WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
      [id, tenantId],
    );
    if (!req) throw Errors.notFound('Approval request');
    if (req.status !== 'pending') throw Errors.invalidState('approval_not_pending', `This request was already ${req.status}`);
    return req;
  }

  private async expire(sql: Sql, req: ApprovalRow): Promise<ApprovalRow> {
    const row = await sql.one<ApprovalRow>(`UPDATE approval_requests SET status = 'expired' WHERE id = $1 RETURNING *`, [req.id]);
    await this.audit.record(sql, {
      tenantId: req.tenant_id,
      actor: 'system',
      action: 'approval.expired',
      target: { type: 'approval_request', id: req.id },
    });
    return row;
  }
}
