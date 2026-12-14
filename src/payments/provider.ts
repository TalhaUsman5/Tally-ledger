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

export interface Bank {
  /** The provider's code for the bank, e.g. '058'. */
  code: string;
  name: string;
}

/** What an inbound webhook is about, in our terms. */
export type SubjectKind = 'charge' | 'transfer' | 'refund';

/** A verified inbound webhook, reduced to what the inbox needs. */
export interface ProviderEvent {
  /** The same for every redelivery of one event: the inbox's dedupe key. */
  dedupeKey: string;
  /** The provider's own name for the event, kept for operators. */
  type: string;
  /**
   * Which of our objects it is about: a charge by its reference, a transfer by
   * its reference (our withdrawal id), a refund by the provider's refund id.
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
