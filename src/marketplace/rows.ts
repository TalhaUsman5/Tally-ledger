/** Database row shapes (snake_case, int8 → bigint) and their API views (amounts as strings). */
import type { Currency } from '../common/money.js';
import type { TransitionRow } from './state-machines.js';

export interface VendorRow {
  id: string;
  tenant_id: string;
  name: string;
  kyc_tier: number;
  created_at: Date;
}

export interface PayoutAccountRow {
  id: string;
  tenant_id: string;
  vendor_id: string;
  source: 'verified' | 'legacy';
  bank_code: string | null;
  bank_name: string | null;
  account_number: string | null;
  account_name: string | null;
  recipient_code: string;
  status: 'active' | 'replaced';
  usable_from: Date;
  created_by: string;
  created_at: Date;
  replaced_at: Date | null;
}

/** ••••4567: enough for the owner to recognise, too little to reuse. */
export const maskAccountNumber = (n: string | null) => (n ? `••••${n.slice(-4)}` : null);

export function payoutAccountView(a: PayoutAccountRow, now = new Date()) {
  return {
    id: a.id,
    source: a.source,
    bankCode: a.bank_code,
    bankName: a.bank_name,
    accountNumber: maskAccountNumber(a.account_number),
    accountName: a.account_name,
    recipientCode: a.recipient_code,
    usableFrom: a.usable_from.toISOString(),
    onHold: a.usable_from > now,
    createdAt: a.created_at.toISOString(),
  };
}

export type OrderStatus = 'awaiting_payment' | 'paid' | 'settled';

export interface OrderRow {
  id: string;
  tenant_id: string;
  vendor_id: string;
  idempotency_key: string;
  buyer_email: string;
  currency: string;
  amount: bigint;
  commission_bps: number;
  vat_bps: number;
  status: OrderStatus;
  paystack_reference: string;
  authorization_url: string | null;
  paystack_fee: bigint | null;
  refunded_amount: bigint;
  /** Open and lost chargebacks. */
  disputed_amount: bigint;
  paid_at: Date | null;
  settled_at: Date | null;
  created_at: Date;
}

export interface PayoutHoldRow {
  id: string;
  tenant_id: string;
  order_id: string;
  vendor_id: string;
  currency: string;
  settled_amount: bigint;
  vendor_amount: bigint;
  commission_amount: bigint;
  vat_amount: bigint;
  refunded_total: bigint;
  vendor_refunded: bigint;
  vat_refunded: bigint;
  release_at: Date;
  status: 'pending' | 'released';
  released_at: Date | null;
}

export type RefundStatus = 'pending' | 'processing' | 'processed' | 'failed' | 'needs_review';

export interface RefundRow {
  id: string;
  tenant_id: string;
  order_id: string;
  idempotency_key: string;
  currency: string;
  amount: bigint;
  stage: 'escrow' | 'settled';
  vendor_part: bigint;
  fee_part: bigint;
  vat_part: bigint;
  status: RefundStatus;
  provider_refund_id: string | null;
  hold_journal_id: string;
  failure_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export type WithdrawalStatus = 'funds_held' | 'transfer_pending' | 'unknown' | 'completed' | 'failed' | 'reversed';

export interface WithdrawalRow {
  id: string;
  tenant_id: string;
  vendor_id: string;
  idempotency_key: string;
  currency: string;
  amount: bigint;
  recipient_code: string;
  payout_account_id: string | null;
  status: WithdrawalStatus;
  hold_journal_id: string;
  provider_transfer_code: string | null;
  failure_reason: string | null;
  attempts: number;
  created_at: Date;
  updated_at: Date;
}

export type DisputeStatus = 'open' | 'won' | 'lost';

export interface DisputeEvidenceInput {
  customerName: string;
  customerEmail: string;
  customerPhone?: string;
  serviceDetails: string;
  deliveryAddress?: string;
  deliveryDate?: string;
}

export interface DisputeRow {
  id: string;
  tenant_id: string;
  order_id: string;
  vendor_id: string;
  provider_dispute_id: string;
  currency: string;
  claimed_amount: bigint;
  amount: bigint;
  stage: 'escrow' | 'pending' | 'available';
  vendor_part: bigint;
  commission_part: bigint;
  vat_part: bigint;
  debt: bigint;
  status: DisputeStatus;
  reason: string | null;
  provider_status: string;
  due_at: Date | null;
  evidence: DisputeEvidenceInput | null;
  evidence_by: string | null;
  evidence_at: Date | null;
  response: 'accepted' | 'contested' | null;
  responded_by: string | null;
  responded_at: Date | null;
  hold_journal_id: string;
  close_journal_id: string | null;
  created_at: Date;
  updated_at: Date;
  resolved_at: Date | null;
}

/** For staff. Vendors get vendorDisputeView: no actor ids. */
export const disputeView = (d: DisputeRow) => ({
  ...vendorDisputeView(d),
  stage: d.stage,
  commissionPart: d.commission_part.toString(),
  vatPart: d.vat_part.toString(),
  providerDisputeId: d.provider_dispute_id,
  providerStatus: d.provider_status,
  evidenceBy: d.evidence_by,
  respondedBy: d.responded_by,
});

export const vendorDisputeView = (d: DisputeRow) => ({
  id: d.id,
  orderId: d.order_id,
  vendorId: d.vendor_id,
  status: d.status,
  currency: d.currency,
  claimedAmount: d.claimed_amount.toString(),
  amount: d.amount.toString(),
  /** What came out of the vendor's share (0 while the order wasn't settled). */
  vendorPart: d.vendor_part.toString(),
  debt: d.debt.toString(),
  reason: d.reason,
  dueAt: d.due_at?.toISOString() ?? null,
  evidence: d.evidence,
  evidenceAt: d.evidence_at?.toISOString() ?? null,
  response: d.response,
  respondedAt: d.responded_at?.toISOString() ?? null,
  createdAt: d.created_at.toISOString(),
  resolvedAt: d.resolved_at?.toISOString() ?? null,
});

export interface FxQuoteRow {
  id: string;
  tenant_id: string;
  vendor_id: string;
  from_currency: string;
  to_currency: string;
  from_amount: bigint;
  to_amount: bigint;
  rate: string;
  expires_at: Date;
  used_at: Date | null;
  journal_id: string | null;
  created_at: Date;
}

export const orderView = (o: OrderRow) => ({
  id: o.id,
  vendorId: o.vendor_id,
  status: o.status,
  currency: o.currency,
  amount: o.amount.toString(),
  refundedAmount: o.refunded_amount.toString(),
  disputedAmount: o.disputed_amount.toString(),
  commissionBps: o.commission_bps,
  vatBps: o.vat_bps,
  paystackReference: o.paystack_reference,
  authorizationUrl: o.authorization_url,
  paystackFee: o.paystack_fee?.toString() ?? null,
  paidAt: o.paid_at?.toISOString() ?? null,
  settledAt: o.settled_at?.toISOString() ?? null,
  createdAt: o.created_at.toISOString(),
});

export const refundView = (r: RefundRow) => ({
  id: r.id,
  orderId: r.order_id,
  status: r.status,
  stage: r.stage,
  currency: r.currency,
  amount: r.amount.toString(),
  vendorPart: r.vendor_part.toString(),
  feePart: r.fee_part.toString(),
  vatPart: r.vat_part.toString(),
  providerRefundId: r.provider_refund_id,
  failureReason: r.failure_reason,
  createdAt: r.created_at.toISOString(),
});

export const withdrawalView = (w: WithdrawalRow) => ({
  id: w.id,
  vendorId: w.vendor_id,
  status: w.status,
  currency: w.currency,
  amount: w.amount.toString(),
  providerTransferCode: w.provider_transfer_code,
  failureReason: w.failure_reason,
  createdAt: w.created_at.toISOString(),
});

export const quoteView = (q: FxQuoteRow) => ({
  id: q.id,
  vendorId: q.vendor_id,
  fromCurrency: q.from_currency,
  toCurrency: q.to_currency,
  fromAmount: q.from_amount.toString(),
  toAmount: q.to_amount.toString(),
  rate: q.rate,
  expiresAt: q.expires_at.toISOString(),
  usedAt: q.used_at?.toISOString() ?? null,
  journalId: q.journal_id,
});

/** A status log row for the API. `by` (request or job) is for the tenant's operators, not vendors. */
export function statusChangeView(row: TransitionRow, opts: { withContext: boolean }) {
  return {
    from: row.from_status,
    to: row.to_status,
    reason: row.reason,
    at: row.at.toISOString(),
    ...(opts.withContext ? { by: row.context } : {}),
  };
}

export function approvalView(r: ApprovalRow) {
  return {
    id: r.id,
    kind: r.kind,
    vendorId: r.payload.vendorId,
    adjustment:
      r.kind === 'vendor_adjustment'
        ? { vendorId: r.payload.vendorId, currency: r.payload.currency, amount: r.payload.amount, direction: r.payload.direction }
        : null,
    kycChange: r.kind === 'kyc_tier_change' ? { vendorId: r.payload.vendorId, tier: r.payload.tier } : null,
    memo: r.memo,
    status: r.status,
    requestedBy: r.requested_by,
    requestedAt: r.requested_at.toISOString(),
    expiresAt: r.expires_at.toISOString(),
    decidedBy: r.decided_by,
    decidedAt: r.decided_at?.toISOString() ?? null,
    decisionNote: r.decision_note,
    journalId: r.journal_id,
  };
}

export interface AdjustmentPayload {
  vendorId: string;
  currency: Currency;
  /** Minor units, as a string (jsonb has no bigint). */
  amount: string;
  /** credit: the vendor's available balance goes up; debit: it goes down. */
  direction: 'credit' | 'debit';
}

/** A staff request to change a vendor's verification level. */
export interface KycChangePayload {
  vendorId: string;
  tier: 0 | 1 | 2;
}

export type ApprovalRow = ApprovalBase &
  ({ kind: 'vendor_adjustment'; payload: AdjustmentPayload } | { kind: 'kyc_tier_change'; payload: KycChangePayload });

interface ApprovalBase {
  id: string;
  tenant_id: string;
  memo: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  requested_by: string;
  requested_at: Date;
  expires_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  decision_note: string | null;
  journal_id: string | null;
}
