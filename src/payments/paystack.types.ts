/**
 * The slice of Paystack this service uses. Amounts are in minor units
 * (kobo for NGN), as in Paystack's own API.
 */
export interface PaystackClient {
  initializeTransaction(input: {
    email: string;
    amount: bigint;
    currency: string;
    reference: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ authorizationUrl: string; accessCode: string }>;

  /** null when Paystack has no transaction with this reference. */
  verifyTransaction(reference: string): Promise<VerifiedCharge | null>;

  initiateTransfer(input: {
    reference: string;
    amount: bigint;
    currency: string;
    recipient: string;
    reason: string;
  }): Promise<{ transferCode: string; status: string }>;

  /** null when Paystack has no transfer with this reference. */
  verifyTransfer(reference: string): Promise<{ status: string; transferCode: string } | null>;

  createRefund(input: { transactionReference: string; amount: bigint; currency: string }): Promise<{
    refundId: string;
    status: string;
  }>;

  /** null when Paystack has no refund with this id. */
  fetchRefund(refundId: string): Promise<{ status: string } | null>;
}

export interface VerifiedCharge {
  reference: string;
  status: string; // 'success' | 'failed' | 'abandoned' | ...
  amount: bigint;
  currency: string;
  fees: bigint;
}

export const PAYSTACK_CLIENT = Symbol('PAYSTACK_CLIENT');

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
