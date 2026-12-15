import { Inject, Injectable } from '@nestjs/common';
import { Errors } from '../common/errors.js';
import { Database } from '../db/database.js';
import { SystemAccounts, vendorAvailableAccount, vendorPendingAccount } from '../ledger/accounts.service.js';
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
      VendorRow & { sandbox: boolean; payout_hold_seconds: number; commission_bps: number; vat_bps: number; bank_change_hold_seconds: number }
    >(
      `SELECT v.*, t.payout_hold_seconds, t.commission_bps, t.vat_bps, t.bank_change_hold_seconds FROM vendors v JOIN tenants t ON t.id = v.tenant_id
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
      vatBps: v.vat_bps,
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
    // Sales are itemised from their payout hold, which keeps the split as settled.
    const saleOrders = rows.filter((r) => r.kind === 'order_settled' && r.metadata.orderId).map((r) => r.metadata.orderId as string);
    const holds = saleOrders.length
      ? await this.db.tenant(tenantId).many<{ order_id: string; settled_amount: bigint; commission_amount: bigint; vat_amount: bigint; vendor_amount: bigint }>(
          `SELECT order_id, settled_amount, commission_amount, vat_amount, vendor_amount FROM payout_holds
           WHERE tenant_id = $1 AND order_id = ANY($2::uuid[])`,
          [tenantId, saleOrders],
        )
      : [];
    const byOrder = new Map(holds.map((h) => [h.order_id, h]));
    const breakdown = (r: (typeof rows)[number]) => {
      const h = r.kind === 'order_settled' ? byOrder.get(r.metadata.orderId as string) : undefined;
      return h ? { gross: s(h.settled_amount), commission: s(h.commission_amount), vat: s(h.vat_amount), net: s(h.vendor_amount) } : null;
    };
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
        breakdown: breakdown(r),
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
      vat: bigint;
      refunds: bigint;
      net: bigint;
    }>(
      `WITH months AS (
         SELECT generate_series(date_trunc('month', now()) - make_interval(months => $4 - 1), date_trunc('month', now()), interval '1 month') AS month
       )
       SELECT m.month,
              COUNT(o.id)::bigint AS orders,
              COALESCE(SUM(o.amount), 0)::bigint AS gross,
              COALESCE(SUM(h.commission_amount - (h.refunded_total - h.vendor_refunded - h.vat_refunded)), 0)::bigint AS commission,
              COALESCE(SUM(h.vat_amount - h.vat_refunded), 0)::bigint AS vat,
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
        vat: s(r.vat),
        refunds: s(r.refunds),
        net: s(r.net),
      })),
    };
  }

  /**
   * The marketplace's own takings by month, for ops: sales, refunds, and from the
   * ledger the commission earned, the VAT collected for the tax authority and the
   * Paystack fees the marketplace absorbed. Ledger figures are by journal date and
   * already net of refunds, so they always agree with the books.
   */
  async fees(tenantId: string, currency: string, months: number) {
    const rows = await this.db.tenant(tenantId).many<{
      month: Date;
      orders: bigint;
      sales: bigint;
      refunds: bigint;
      commission: bigint;
      vat: bigint;
      paystack_fees: bigint;
    }>(
      `WITH months AS (
         SELECT generate_series(date_trunc('month', now()) - make_interval(months => $3 - 1), date_trunc('month', now()), interval '1 month') AS month
       )
       SELECT m.month, o.orders, o.sales, r.refunds, l.commission, l.vat, l.paystack_fees
       FROM months m
       CROSS JOIN LATERAL (
         SELECT COUNT(*)::bigint AS orders, COALESCE(SUM(amount), 0)::bigint AS sales FROM orders
         WHERE tenant_id = $1 AND currency = $2 AND paid_at >= m.month AND paid_at < m.month + interval '1 month'
       ) o
       CROSS JOIN LATERAL (
         SELECT COALESCE(SUM(amount), 0)::bigint AS refunds FROM refunds
         WHERE tenant_id = $1 AND currency = $2 AND status = 'processed' AND updated_at >= m.month AND updated_at < m.month + interval '1 month'
       ) r
       CROSS JOIN LATERAL (
         SELECT COALESCE(SUM(-p.amount) FILTER (WHERE a.code = $4), 0)::bigint AS commission,
                COALESCE(SUM(-p.amount) FILTER (WHERE a.code = $5), 0)::bigint AS vat,
                COALESCE(SUM(p.amount) FILTER (WHERE a.code = $6), 0)::bigint AS paystack_fees
         FROM postings p
         JOIN accounts a ON a.id = p.account_id
         JOIN journal_entries j ON j.id = p.journal_id
         WHERE a.tenant_id = $1 AND a.currency = $2 AND a.code IN ($4, $5, $6)
           AND j.effective_at >= m.month AND j.effective_at < m.month + interval '1 month'
       ) l
       ORDER BY m.month`,
      [tenantId, currency, months, SystemAccounts.commission.code, SystemAccounts.vatPayable.code, SystemAccounts.paystackFees.code],
    );
    return {
      currency,
      months: rows.map((r) => ({
        month: r.month.toISOString().slice(0, 7),
        orders: Number(r.orders),
        sales: s(r.sales),
        refunds: s(r.refunds),
        commission: s(r.commission),
        vat: s(r.vat),
        paystackFees: s(r.paystack_fees),
        netRevenue: s(r.commission - r.paystack_fees),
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
      commission: bigint;
      vat: bigint;
      status: string;
      release_at: Date;
      released_at: Date | null;
      settled_at: Date;
      refund_in_flight: boolean;
    }>(
      `SELECT h.id, h.order_id, h.currency, (h.vendor_amount - h.vendor_refunded) AS amount, h.settled_amount, h.refunded_total,
              h.commission_amount - (h.refunded_total - h.vendor_refunded - h.vat_refunded) AS commission,
              h.vat_amount - h.vat_refunded AS vat, h.status, h.release_at, h.released_at, o.settled_at,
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
        commission: s(r.commission),
        vat: s(r.vat),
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
