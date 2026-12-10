import {
  type PaystackClient,
  ProviderRejectedError,
  ProviderUnavailableError,
  type VerifiedCharge,
} from './paystack.types.js';

class NotFound extends Error {}

interface PaystackEnvelope<T> {
  status: boolean;
  message: string;
  data: T;
}

const toNumber = (amount: bigint): number => {
  if (amount > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('amount too large for the Paystack API');
  return Number(amount);
};

/** Real client for https://api.paystack.co. Use a test-mode secret key outside production. */
export class HttpPaystackClient implements PaystackClient {
  constructor(
    private readonly secretKey: string,
    private readonly baseUrl = 'https://api.paystack.co',
    private readonly timeoutMs = 10_000,
  ) {}

  async initializeTransaction(input: Parameters<PaystackClient['initializeTransaction']>[0]) {
    const data = await this.call<{ authorization_url: string; access_code: string }>('POST', '/transaction/initialize', {
      email: input.email,
      amount: toNumber(input.amount),
      currency: input.currency,
      reference: input.reference,
      metadata: input.metadata,
    });
    return { authorizationUrl: data.authorization_url, accessCode: data.access_code };
  }

  async verifyTransaction(reference: string): Promise<VerifiedCharge | null> {
    const data = await this.maybe(() =>
      this.call<{ reference: string; status: string; amount: number; currency: string; fees: number | null }>(
        'GET',
        `/transaction/verify/${encodeURIComponent(reference)}`,
      ),
    );
    if (!data) return null;
    return {
      reference: data.reference,
      status: data.status,
      amount: BigInt(data.amount),
      currency: data.currency,
      fees: BigInt(data.fees ?? 0),
    };
  }

  async initiateTransfer(input: Parameters<PaystackClient['initiateTransfer']>[0]) {
    const data = await this.call<{ transfer_code: string; status: string }>('POST', '/transfer', {
      source: 'balance',
      amount: toNumber(input.amount),
      currency: input.currency,
      recipient: input.recipient,
      reference: input.reference, // Paystack rejects a second transfer with the same reference
      reason: input.reason,
    });
    return { transferCode: data.transfer_code, status: data.status };
  }

  async verifyTransfer(reference: string) {
    const data = await this.maybe(() =>
      this.call<{ status: string; transfer_code: string }>('GET', `/transfer/verify/${encodeURIComponent(reference)}`),
    );
    return data ? { status: data.status, transferCode: data.transfer_code } : null;
  }

  async createRefund(input: Parameters<PaystackClient['createRefund']>[0]) {
    const data = await this.call<{ id: number | string; status: string }>('POST', '/refund', {
      transaction: input.transactionReference,
      amount: toNumber(input.amount),
      currency: input.currency,
    });
    return { refundId: String(data.id), status: data.status };
  }

  async fetchRefund(refundId: string) {
    const data = await this.maybe(() => this.call<{ status: string }>('GET', `/refund/${encodeURIComponent(refundId)}`));
    return data ? { status: data.status } : null;
  }

  private async maybe<T>(fn: () => Promise<T>): Promise<T | null> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof NotFound) return null;
      throw err;
    }
  }

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.secretKey}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      // Timeout or network failure: the request may or may not have been applied.
      throw new ProviderUnavailableError(`${method} ${path}: ${(err as Error).message}`);
    }
    const json = (await response.json().catch(() => null)) as PaystackEnvelope<T> | null;
    if (response.status >= 500 || response.status === 429) {
      throw new ProviderUnavailableError(`${method} ${path}: HTTP ${response.status}`);
    }
    if (response.status === 404) throw new NotFound();
    if (!response.ok || !json?.status) {
      throw new ProviderRejectedError(json?.message ?? `${method} ${path}: HTTP ${response.status}`);
    }
    return json.data;
  }
}
