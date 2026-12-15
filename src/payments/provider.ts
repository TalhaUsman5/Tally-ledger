/**
 * What the marketplace needs from a payment provider, in the marketplace's own
 * terms. An adapter (paystack.ts, or paystack.fake.ts in tests) translates to
 * and from one provider's API. Nothing outside src/payments sees a provider's
 * status names, event names or signature scheme.
 *
 * Amounts are in minor units. Statuses are reduced to the few states our state
 * machines act on; anything else a provider reports ("ongoing", "otp",
 * "queued", ...) is 'pending', which callers treat as "ask again later".
 */
export type ChargeState = 'pending' | 'succeeded' | 'failed';
export type TransferState = 'pending' | 'succeeded' | 'failed' | 'reversed';
export type RefundState = 'pending' | 'processed' | 'failed';
/** won: the buyer's bank sided with the merchant (or dropped it); lost: the buyer gets the money. */
export type DisputeState = 'open' | 'won' | 'lost';

export interface Charge {
  reference: string;
  state: ChargeState;
  amount: bigint;
  currency: string;
  fees: bigint;
  /** The provider's own word for the status, for logs and error messages. */
  providerStatus: string;
}

export interface Transfer {
  state: TransferState;
  transferCode: string;
  providerStatus: string;
}

export interface ProviderRefund {
  refundId: string;
  state: RefundState;
  providerStatus: string;
}

export interface ProviderDispute {
  disputeId: string;
  /** The disputed charge's reference (our order's). */
  chargeReference: string;
  amount: bigint;
  currency: string;
  state: DisputeState;
  /** The buyer's bank's reason, as the provider words it (e.g. "fraud"), when given. */
  reason: string | null;
  /** When the merchant must answer by. */
  dueAt: Date | null;
  providerStatus: string;
}

/** What the vendor says happened, for the buyer's bank. */
export interface DisputeEvidence {
  customerName: string;
  customerEmail: string;
  customerPhone?: string;
  serviceDetails: string;
  deliveryAddress?: string;
  /** YYYY-MM-DD */
  deliveryDate?: string;
}

export type SettlementLineKind = 'charge' | 'refund' | 'chargeback';

/** One item a settlement paid out (a charge) or took back (a refund or lost chargeback). */
export interface SettlementLine {
  kind: SettlementLineKind;
  /** A charge's reference, a refund's or dispute's provider id. */
  reference: string;
  /** Gross: what the buyer paid, or what was given back. */
  amount: bigint;
  /** The provider's fee on a charge. */
  fees: bigint;
}

/** A payout from the provider to the merchant's bank account. */
export interface ProviderSettlement {
  settlementId: string;
  currency: string;
  /** The day it was paid out, YYYY-MM-DD (Lagos). */
  settledOn: string;
  /** Only 'paid' settlements have left the provider. */
  state: 'pending' | 'paid' | 'failed';
  /** What the bank should receive. */
  amount: bigint;
  lines: SettlementLine[];
}

export interface Bank {
  /** The provider's code for the bank, e.g. '058'. */
  code: string;
  name: string;
}

/** What an inbound webhook is about, in our terms. */
export type SubjectKind = 'charge' | 'transfer' | 'refund' | 'dispute';

/** A verified inbound webhook, reduced to what the inbox needs. */
export interface ProviderEvent {
  /** The same for every redelivery of one event: the inbox's dedupe key. */
  dedupeKey: string;
  /** The provider's own name for the event, kept for operators. */
  type: string;
  /**
   * Which of our objects it is about: a charge by its reference, a transfer by
   * its reference (our withdrawal id), a refund or dispute by the provider's id.
   * null for events we don't act on.
   */
  subject: { kind: SubjectKind; reference: string } | null;
  payload: unknown;
}

export interface PaymentProvider {
  /** Matches the webhook route: POST /webhooks/<name>. */
  readonly name: string;

  initializeCharge(input: {
    email: string;
    amount: bigint;
    currency: string;
    reference: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ authorizationUrl: string; accessCode: string }>;

  /** null when the provider has no charge with this reference. */
  verifyCharge(reference: string): Promise<Charge | null>;

  /** The reference is ours and the provider refuses a second transfer with it. */
  initiateTransfer(input: {
    reference: string;
    amount: bigint;
    currency: string;
    recipient: string;
    reason: string;
  }): Promise<Transfer>;

  /** null when the provider has no transfer with this reference. */
  verifyTransfer(reference: string): Promise<Transfer | null>;

  createRefund(input: { chargeReference: string; amount: bigint; currency: string }): Promise<ProviderRefund>;

  /** null when the provider has no refund with this id. */
  fetchRefund(refundId: string): Promise<ProviderRefund | null>;

  /** null when the provider has no dispute with this id. */
  fetchDispute(disputeId: string): Promise<ProviderDispute | null>;

  /**
   * Answers a dispute: accept (the buyer is refunded) or contest it with the
   * vendor's evidence. Returns the dispute as the provider now sees it.
   */
  respondToDispute(input: {
    disputeId: string;
    decision: 'accept' | 'contest';
    amount: bigint;
    evidence: DisputeEvidence | null;
    message: string;
  }): Promise<ProviderDispute>;

  /** Settlements paid out (or due) between these days, inclusive, with their lines. */
  listSettlements(input: { from: string; to: string }): Promise<ProviderSettlement[]>;

  /** Banks a payout can be sent to in this currency. */
  listBanks(currency: string): Promise<Bank[]>;

  /**
   * Asks the bank who holds an account. null when there is no such account
   * (or the bank won't say), which callers treat as "can't verify".
   */
  resolveAccount(input: { bankCode: string; accountNumber: string }): Promise<{ accountName: string } | null>;

  /** Registers a verified account as a transfer destination; returns its code. */
  createRecipient(input: { name: string; bankCode: string; accountNumber: string; currency: string }): Promise<{ recipientCode: string }>;

  /**
   * Checks the webhook's signature over the raw body, then maps it to a
   * ProviderEvent. Throws InvalidWebhookError if either step fails.
   */
  parseWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): ProviderEvent;
}

export const PAYMENT_PROVIDER = Symbol('PAYMENT_PROVIDER');

/** The provider definitely did not act on the request (4xx, validation, etc.). */
export class ProviderRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderRejectedError';
  }
}

/**
 * We do not know whether the provider acted: timeout, connection reset, 5xx.
 * Never treat this as failure when money may have moved.
 */
export class ProviderUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderUnavailableError';
  }
}

/** An inbound webhook that is unsigned, wrongly signed or unreadable. */
export class InvalidWebhookError extends Error {
  constructor(
    readonly reason: 'invalid_signature' | 'invalid_payload',
    message: string,
  ) {
    super(message);
    this.name = 'InvalidWebhookError';
  }
}
