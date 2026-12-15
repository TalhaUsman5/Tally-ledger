import { Inject, Injectable } from '@nestjs/common';
import { Errors } from '../common/errors.js';
import { Database } from '../db/database.js';
import { vendorAvailableAccount, vendorPendingAccount } from '../ledger/accounts.service.js';
import { orderView, payoutAccountView, withdrawalView, type OrderRow, type PayoutAccountRow, type VendorRow, type WithdrawalRow } from './rows.js';

const s = (v: bigint | null | undefined) => (v ?? 0n).toString();

/**
 * Read models for the vendor dashboard. Everything here is derived from the
 * ledger and the operational tables; nothing is stored twice.
 */
@Injectable()
export class PortalService {
  constructor(@Inject(Database) private readonly db: Database) {}

  async listVendors(tenantId: string) {
    const rows = await this.db.tenant(tenantId).many<VendorRow & { recipient_code: string | null }>(
      `SELECT v.*, pa.recipient_code FROM vendors v
       LEFT JOIN payout_accounts pa ON pa.vendor_id = v.id AND pa.status = 'active'
       WHERE v.tenant_id = $1 ORDER BY v.created_at, v.name`,
      [tenantId],
    );
    return rows.map((v) => ({
      id: v.id,
      name: v.name,
      paystackRecipientCode: v.recipient_code,
      kycTier: v.kyc_tier,
      createdAt: v.created_at.toISOString(),
    }));
  }

  async vendor(tenantId: string, vendorId: string) {
    const v = await this.db.tenant(tenantId).maybeOne<
      VendorRow & { sandbox: boolean; payout_hold_seconds: number; commission_bps: number; bank_change_hold_seconds: number }
    >(
      `SELECT v.*, t.payout_hold_seconds, t.commission_bps, t.bank_change_hold_seconds FROM vendors v JOIN tenants t ON t.id = v.tenant_id
       WHERE v.id = $1 AND v.tenant_id = $2`,
      [vendorId, tenantId],
    );
    if (!v) throw Errors.notFound('Vendor');
    const account = await this.db
      .tenant(tenantId)
      .maybeOne<PayoutAccountRow>(`SELECT * FROM payout_accounts WHERE vendor_id = $1 AND status = 'active'`, [vendorId]);
    return {
      id: v.id,
      name: v.name,
      paystackRecipientCode: account?.recipient_code ?? null,
      payoutAccount: account ? payoutAccountView(account) : null,
      createdAt: v.created_at.toISOString(),
      payoutHoldSeconds: v.payout_hold_seconds,
      bankChangeHoldSeconds: v.bank_change_hold_seconds,
      commissionBps: v.commission_bps,
      sandbox: v.sandbox,
      kycTier: v.kyc_tier,
    };
  }

  /**
   * One row per (journal, currency) that touched the vendor's wallets, with
   * the change to each bucket. A payout release nets to zero (pending →
   * available); an FX conversion yields one row per currency.
   */
  async activity(
    tenantId: string,
    vendorId: string,
    opts: { currency?: string; direction?: 'in' | 'out'; cursor?: string; limit: number },
  ) {
    await this.vendor(tenantId, vendorId);
    let after: [string, string, string] | null = null;
    if (opts.cursor) {
      const parts = Buffer.from(opts.cursor, 'base64url').toString('utf8').split('|');
      if (parts.length !== 3) throw Errors.validation('Invalid cursor');
      after = parts as [string, string, string];
    }
    const rows = await this.db.tenant(tenantId).many<{
      journal_id: string;
      kind: string;
      effective_at: Date;
      metadata: Record<string, unknown>;
      currency: string;
      available_delta: bigint;
      pending_delta: bigint;
    }>(
      `SELECT j.id AS journal_id, j.kind, j.effective_at, j.metadata, p.currency,
              SUM(CASE WHEN a.code = $2 THEN -p.amount ELSE 0 END)::bigint AS available_delta,
              SUM(CASE WHEN a.code = $3 THEN -p.amount ELSE 0 END)::bigint AS pending_delta
       FROM postings p
       JOIN accounts a ON a.id = p.account_id
       JOIN journal_entries j ON j.id = p.journal_id
       WHERE a.tenant_id = $1 AND a.code IN ($2, $3)
         AND ($4::text IS NULL OR p.currency = $4)
         AND ($6::timestamptz IS NULL OR (j.effective_at, j.id::text, p.currency::text) < ($6, $7, $8))
       GROUP BY j.id, j.kind, j.effective_at, j.metadata, p.currency
       HAVING ($5::text IS NULL
               OR ($5 = 'in' AND SUM(-p.amount) > 0)
               OR ($5 = 'out' AND SUM(-p.amount) < 0))
       ORDER BY j.effective_at DESC, j.id::text DESC, p.currency::text DESC
       LIMIT $9`,
      [
        tenantId,
        vendorAvailableAccount(vendorId).code,
        vendorPendingAccount(vendorId).code,
        opts.currency ?? null,
        opts.direction ?? null,
        after?.[0] ?? null,
        after?.[1] ?? null,
        after?.[2] ?? null,
        opts.limit,
      ],
    );
    const last = rows[rows.length - 1];
    return {
      data: rows.map((r) => ({
        journalId: r.journal_id,
        kind: r.kind,
        effectiveAt: r.effective_at.toISOString(),
        currency: r.currency,
        net: s(r.available_delta + r.pending_delta),
        availableDelta: s(r.available_delta),
        pendingDelta: s(r.pending_delta),
        orderId: (r.metadata.orderId as string | undefined) ?? null,
        withdrawalId: (r.metadata.withdrawalId as string | undefined) ?? null,
        refundId: (r.metadata.refundId as string | undefined) ?? null,
        quoteId: (r.metadata.quoteId as string | undefined) ?? null,
      })),
      nextCursor:
        rows.length === opts.limit && last
          ? Buffer.from(`${last.effective_at.toISOString()}|${last.journal_id}|${last.currency}`).toString('base64url')
          : null,
    };
  }

  /** Monthly sales for the last `months` months, zero-filled. */
  async earnings(tenantId: string, vendorId: string, currency: string, months: number) {
    await this.vendor(tenantId, vendorId);
    const rows = await this.db.tenant(tenantId).many<{
      month: Date;
      orders: bigint;
      gross: bigint;
      commission: bigint;
      refunds: bigint;
      net: bigint;
    }>(
      `WITH months AS (
         SELECT generate_series(date_trunc('month', now()) - make_interval(months => $4 - 1), date_trunc('month', now()), interval '1 month') AS month
       )
       SELECT m.month,
              COUNT(o.id)::bigint AS orders,
              COALESCE(SUM(o.amount), 0)::bigint AS gross,
              COALESCE(SUM(h.commission_amount - (h.refunded_total - h.vendor_refunded)), 0)::bigint AS commission,
              COALESCE(SUM(o.refunded_amount), 0)::bigint AS refunds,
              COALESCE(SUM(h.vendor_amount - h.vendor_refunded), 0)::bigint AS net
       FROM months m
       LEFT JOIN orders o ON date_trunc('month', o.settled_at) = m.month
         AND o.tenant_id = $1 AND o.vendor_id = $2 AND o.currency = $3 AND o.status = 'settled'
       LEFT JOIN payout_holds h ON h.order_id = o.id
       GROUP BY m.month ORDER BY m.month`,
      [tenantId, vendorId, currency, months],
    );
    return {
      currency,
      months: rows.map((r) => ({
        month: r.month.toISOString().slice(0, 7),
        orders: Number(r.orders),
        gross: s(r.gross),
        commission: s(r.commission),
        refunds: s(r.refunds),
        net: s(r.net),
      })),
    };
  }

  /** Payout holds in the refund window, plus recent releases. */
  async payouts(tenantId: string, vendorId: string) {
    await this.vendor(tenantId, vendorId);
    const rows = await this.db.tenant(tenantId).many<{
      id: string;
      order_id: string;
      currency: string;
      amount: bigint;
      settled_amount: bigint;
      refunded_total: bigint;
      status: string;
      release_at: Date;
      released_at: Date | null;
      settled_at: Date;
      refund_in_flight: boolean;
    }>(
      `SELECT h.id, h.order_id, h.currency, (h.vendor_amount - h.vendor_refunded) AS amount, h.settled_amount, h.refunded_total,
              h.status, h.release_at, h.released_at, o.settled_at,
              EXISTS (SELECT 1 FROM refunds r WHERE r.order_id = h.order_id AND r.status IN ('pending', 'processing', 'needs_review')) AS refund_in_flight
       FROM payout_holds h JOIN orders o ON o.id = h.order_id
       WHERE h.tenant_id = $1 AND h.vendor_id = $2
         AND (h.status = 'pending' OR h.released_at > now() - interval '30 days')
       ORDER BY h.status DESC, h.release_at ASC, h.released_at DESC
       LIMIT 200`,
      [tenantId, vendorId],
    );
    return {
      data: rows.map((r) => ({
        id: r.id,
        orderId: r.order_id,
        currency: r.currency,
        amount: s(r.amount),
        settledAmount: s(r.settled_amount),
        refundedTotal: s(r.refunded_total),
        status: r.status,
        settledAt: r.settled_at.toISOString(),
        releaseAt: r.release_at.toISOString(),
        releasedAt: r.released_at?.toISOString() ?? null,
        blockedByRefund: r.refund_in_flight,
      })),
    };
  }

  async withdrawals(tenantId: string, vendorId: string, limit: number) {
    await this.vendor(tenantId, vendorId);
    const rows = await this.db.tenant(tenantId).many<WithdrawalRow>(
      `SELECT * FROM withdrawals WHERE tenant_id = $1 AND vendor_id = $2 ORDER BY created_at DESC LIMIT $3`,
      [tenantId, vendorId, limit],
    );
    return { data: rows.map((w) => ({ ...withdrawalView(w), updatedAt: w.updated_at.toISOString() })) };
  }

  async orders(tenantId: string, vendorId: string, limit: number) {
    await this.vendor(tenantId, vendorId);
    const rows = await this.db.tenant(tenantId).many<OrderRow>(
      `SELECT * FROM orders WHERE tenant_id = $1 AND vendor_id = $2 ORDER BY created_at DESC LIMIT $3`,
      [tenantId, vendorId, limit],
    );
    return { data: rows.map((o) => ({ ...orderView(o), buyerEmail: o.buyer_email })) };
  }
}
