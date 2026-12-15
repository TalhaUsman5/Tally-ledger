import { sha256 } from '../common/hash.js';
import {
  type Bank,
  type Charge,
  type ChargeState,
  type DisputeEvidence,
  type DisputeState,
  InvalidWebhookError,
  type PaymentProvider,
  type ProviderEvent,
  type ProviderDispute,
  type ProviderRefund,
  type ProviderSettlement,
  ProviderRejectedError,
  ProviderUnavailableError,
  type RefundState,
  type Transfer,
  type TransferState,
} from './provider.js';
import { verifyPaystackSignature } from './signature.js';

// --- Paystack's vocabulary, translated -------------------------------------
//
// Only states that settle something map to a final state. Everything else,
// including statuses Paystack adds later, is 'pending': we ask again later
// rather than guess.

export function paystackChargeState(status: string): ChargeState {
  if (status === 'success') return 'succeeded';
  if (status === 'failed' || status === 'reversed') return 'failed';
  return 'pending'; // ongoing, pending, processing, queued, abandoned (the buyer can still pay)
}

export function paystackTransferState(status: string): TransferState {
  if (status === 'success') return 'succeeded';
  if (status === 'reversed') return 'reversed';
  if (status === 'failed' || status === 'rejected' || status === 'blocked' || status === 'abandoned') return 'failed';
  return 'pending'; // pending, received, otp, processing
}

export function paystackRefundState(status: string): RefundState {
  if (status === 'processed') return 'processed';
  if (status === 'failed') return 'failed';
  return 'pending'; // pending, processing, needs-attention
}

/**
 * A dispute is 'resolved' with the merchant's answer: merchant-accepted means
 * the buyer is refunded; declined means the merchant contested and the bank
 * found for it. 'archived' is closed without the buyer being paid.
 */
export function paystackDisputeState(status: string, resolution: string | null | undefined): DisputeState {
  if (status === 'resolved') return resolution === 'merchant-accepted' ? 'lost' : resolution === 'declined' ? 'won' : 'open';
  if (status === 'archived') return 'won';
  return 'open'; // awaiting-merchant-feedback, awaiting-bank-feedback, pending
}

/** Which Paystack events we act on, and how to find their subject. */
function paystackSubject(event: string, data: Record<string, unknown>): ProviderEvent['subject'] {
  const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : typeof v === 'number' ? String(v) : null);
  let subject: ProviderEvent['subject'] = null;
  if (event === 'charge.success') {
    const reference = str(data.reference);
    if (reference) subject = { kind: 'charge', reference };
  } else if (event === 'transfer.success' || event === 'transfer.failed' || event === 'transfer.reversed') {
    const reference = str(data.reference);
    if (reference) subject = { kind: 'transfer', reference };
  } else if (event.startsWith('charge.dispute.')) {
    const reference = str(data.id);
    if (reference) subject = { kind: 'dispute', reference };
  } else if (event.startsWith('refund.')) {
    const reference = str(data.id) ?? str(data.refund_id);
    if (reference) subject = { kind: 'refund', reference };
  }
  return subject;
}

/**
 * Paystack signs the raw body with HMAC-SHA512 using the secret key and sends
 * the result in x-paystack-signature. The event name is only a hint: handlers
 * re-verify with the API, so a late or out-of-order delivery can't move
 * anything backwards.
 */
export function parsePaystackWebhook(
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
  secretKey: string,
): ProviderEvent {
  const header = headers['x-paystack-signature'];
  if (!verifyPaystackSignature(rawBody, Array.isArray(header) ? header[0] : header, secretKey)) {
    throw new InvalidWebhookError('invalid_signature', 'Webhook signature verification failed');
  }
  let payload: { event?: unknown; data?: Record<string, unknown> };
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new InvalidWebhookError('invalid_payload', 'Webhook body is not JSON');
  }
  if (typeof payload.event !== 'string') throw new InvalidWebhookError('invalid_payload', 'Webhook has no event type');
  const data = payload.data ?? {};
  // Paystack redelivers an event with the same body, so its id (or reference)
  // identifies it; failing both, the body itself does.
  const identity = data.id ?? data.reference ?? sha256(rawBody).toString('hex');
  return {
    dedupeKey: `${payload.event}:${String(identity)}`,
    type: payload.event,
    subject: paystackSubject(payload.event, data),
    payload,
  };
}

// --- The HTTP adapter --------------------------------------------------------

class NotFound extends Error {}

interface PaystackEnvelope<T> {
  status: boolean;
  message: string;
  data: T;
  meta?: { next?: string | null; page?: number; pageCount?: number };
}

interface PaystackDispute {
  id: number | string;
  refund_amount: number | null;
  currency: string;
  status: string;
  resolution: string | null;
  category: string | null;
  due_at: string | null;
  transaction: { reference: string; amount: number; currency: string };
}

/** YYYY-MM-DD in Lagos. */
const lagosDay = (iso: string) => new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });

const toNumber = (amount: bigint): number => {
  if (amount > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('amount too large for the Paystack API');
  return Number(amount);
};

/** Real adapter for https://api.paystack.co. Use a test-mode secret key outside production. */
export class PaystackProvider implements PaymentProvider {
  readonly name = 'paystack';

  constructor(
    private readonly secretKey: string,
    private readonly baseUrl = 'https://api.paystack.co',
    private readonly timeoutMs = 10_000,
  ) {}

  async initializeCharge(input: Parameters<PaymentProvider['initializeCharge']>[0]) {
    const data = await this.call<{ authorization_url: string; access_code: string }>('POST', '/transaction/initialize', {
      email: input.email,
      amount: toNumber(input.amount),
      currency: input.currency,
      reference: input.reference,
      metadata: input.metadata,
    });
    return { authorizationUrl: data.authorization_url, accessCode: data.access_code };
  }

  async verifyCharge(reference: string): Promise<Charge | null> {
    const data = await this.maybe(() =>
      this.call<{ reference: string; status: string; amount: number; currency: string; fees: number | null }>(
        'GET',
        `/transaction/verify/${encodeURIComponent(reference)}`,
      ),
    );
    if (!data) return null;
    return {
      reference: data.reference,
      state: paystackChargeState(data.status),
      providerStatus: data.status,
      amount: BigInt(data.amount),
      currency: data.currency,
      fees: BigInt(data.fees ?? 0),
    };
  }

  async initiateTransfer(input: Parameters<PaymentProvider['initiateTransfer']>[0]): Promise<Transfer> {
    const data = await this.call<{ transfer_code: string; status: string }>('POST', '/transfer', {
      source: 'balance',
      amount: toNumber(input.amount),
      currency: input.currency,
      recipient: input.recipient,
      reference: input.reference, // Paystack rejects a second transfer with the same reference
      reason: input.reason,
    });
    return { transferCode: data.transfer_code, state: paystackTransferState(data.status), providerStatus: data.status };
  }

  async verifyTransfer(reference: string): Promise<Transfer | null> {
    const data = await this.maybe(() =>
      this.call<{ status: string; transfer_code: string }>('GET', `/transfer/verify/${encodeURIComponent(reference)}`),
    );
    return data ? { transferCode: data.transfer_code, state: paystackTransferState(data.status), providerStatus: data.status } : null;
  }

  async createRefund(input: Parameters<PaymentProvider['createRefund']>[0]): Promise<ProviderRefund> {
    const data = await this.call<{ id: number | string; status: string }>('POST', '/refund', {
      transaction: input.chargeReference,
      amount: toNumber(input.amount),
      currency: input.currency,
    });
    return { refundId: String(data.id), state: paystackRefundState(data.status), providerStatus: data.status };
  }

  async fetchRefund(refundId: string): Promise<ProviderRefund | null> {
    const data = await this.maybe(() => this.call<{ status: string }>('GET', `/refund/${encodeURIComponent(refundId)}`));
    return data ? { refundId, state: paystackRefundState(data.status), providerStatus: data.status } : null;
  }

  async fetchDispute(disputeId: string): Promise<ProviderDispute | null> {
    const data = await this.maybe(() => this.call<PaystackDispute>('GET', `/dispute/${encodeURIComponent(disputeId)}`));
    return data ? this.disputeView(data) : null;
  }

  /**
   * Paystack wants a file with every answer: the evidence (or the acceptance)
   * goes up as a text file to the upload URL it signs, then the dispute is
   * resolved naming that file. Contesting also records the evidence fields.
   */
  async respondToDispute(input: Parameters<PaymentProvider['respondToDispute']>[0]): Promise<ProviderDispute> {
    const id = encodeURIComponent(input.disputeId);
    let evidenceId: number | undefined;
    if (input.decision === 'contest') {
      if (!input.evidence) throw new ProviderRejectedError('Contesting a dispute needs evidence');
      const e: DisputeEvidence = input.evidence;
      const created = await this.call<{ id: number }>('POST', `/dispute/${id}/evidence`, {
        customer_email: e.customerEmail,
        customer_name: e.customerName,
        customer_phone: e.customerPhone ?? '',
        service_details: e.serviceDetails,
        delivery_address: e.deliveryAddress,
        delivery_date: e.deliveryDate,
      });
      evidenceId = created.id;
    }
    const fileName = `dispute-${input.disputeId}-${input.decision}.txt`;
    const upload = await this.call<{ signedUrl: string; fileName: string }>(
      'GET',
      `/dispute/${id}/upload_url?${new URLSearchParams({ upload_filename: fileName })}`,
    );
    const body = [input.message, ...(input.evidence ? Object.entries(input.evidence).map(([k, v]) => `${k}: ${v}`) : [])].join('\n');
    let put: Response;
    try {
      put = await fetch(upload.signedUrl, { method: 'PUT', body, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (err) {
      throw new ProviderUnavailableError(`dispute upload: ${(err as Error).message}`);
    }
    if (!put.ok) throw new ProviderUnavailableError(`dispute upload: HTTP ${put.status}`);
    const data = await this.call<PaystackDispute>('PUT', `/dispute/${id}/resolve`, {
      resolution: input.decision === 'accept' ? 'merchant-accepted' : 'declined',
      message: input.message,
      refund_amount: toNumber(input.amount),
      uploaded_filename: upload.fileName,
      ...(evidenceId ? { evidence: evidenceId } : {}),
    });
    return this.disputeView(data);
  }

  /**
   * Settlements and the charges in each. Paystack itemises a settlement's
   * charges but not what it deducted (refunds, chargebacks), so a settlement
   * with deductions arrives with lines that don't add up to its amount, which
   * reconciliation reports for a person to check against the dashboard.
   */
  async listSettlements(input: { from: string; to: string }): Promise<ProviderSettlement[]> {
    const settlements = await this.pages<{
      id: number;
      status: string;
      currency: string;
      total_amount: number;
      settlement_date: string;
    }>(`/settlement?${new URLSearchParams({ from: `${input.from}T00:00:00.000Z`, to: `${input.to}T23:59:59.999Z` })}`);
    const out: ProviderSettlement[] = [];
    for (const s of settlements) {
      const charges = await this.pages<{ reference: string; amount: number; fees: number | null }>(`/settlement/${s.id}/transactions?`);
      out.push({
        settlementId: String(s.id),
        currency: s.currency,
        settledOn: lagosDay(s.settlement_date),
        state: s.status === 'success' ? 'paid' : s.status === 'failed' ? 'failed' : 'pending',
        amount: BigInt(s.total_amount),
        lines: charges.map((c) => ({ kind: 'charge', reference: c.reference, amount: BigInt(c.amount), fees: BigInt(c.fees ?? 0) })),
      });
    }
    return out;
  }

  async listBanks(currency: string): Promise<Bank[]> {
    // Paged by cursor; Nigeria has a few hundred banks and fintechs.
    const banks: Bank[] = [];
    let next: string | null = null;
    for (let page = 0; page < 20; page++) {
      const params = new URLSearchParams({ currency, use_cursor: 'true', perPage: '100' });
      if (next) params.set('next', next);
      const env = await this.envelope<Array<{ code: string; name: string; active: boolean; is_deleted?: boolean }>>(
        'GET',
        `/bank?${params}`,
      );
      for (const b of env.data) if (b.active && !b.is_deleted) banks.push({ code: b.code, name: b.name });
      next = env.meta?.next ?? null;
      if (!next) break;
    }
    return banks;
  }

  async resolveAccount(input: { bankCode: string; accountNumber: string }) {
    const params = new URLSearchParams({ account_number: input.accountNumber, bank_code: input.bankCode });
    try {
      const data = await this.call<{ account_name: string }>('GET', `/bank/resolve?${params}`);
      return data.account_name ? { accountName: data.account_name } : null;
    } catch (err) {
      // Paystack answers 422 "Could not resolve account name" for unknown accounts.
      if (err instanceof NotFound || err instanceof ProviderRejectedError) return null;
      throw err;
    }
  }

  async createRecipient(input: { name: string; bankCode: string; accountNumber: string; currency: string }) {
    // Paystack returns the existing recipient for an account it already has.
    const data = await this.call<{ recipient_code: string }>('POST', '/transferrecipient', {
      type: 'nuban',
      name: input.name,
      account_number: input.accountNumber,
      bank_code: input.bankCode,
      currency: input.currency,
    });
    return { recipientCode: data.recipient_code };
  }

  parseWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): ProviderEvent {
    return parsePaystackWebhook(rawBody, headers, this.secretKey);
  }

  private disputeView(d: PaystackDispute): ProviderDispute {
    return {
      disputeId: String(d.id),
      chargeReference: d.transaction.reference,
      amount: BigInt(d.refund_amount ?? d.transaction.amount),
      currency: d.currency ?? d.transaction.currency,
      state: paystackDisputeState(d.status, d.resolution),
      reason: d.category ?? null,
      dueAt: d.due_at ? new Date(d.due_at) : null,
      providerStatus: d.resolution ? `${d.status}:${d.resolution}` : d.status,
    };
  }

  /** Every page of a page-numbered list (at most 50 pages of 100). */
  private async pages<T>(path: string): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; page <= 50; page++) {
      const sep = path.endsWith('?') ? '' : '&';
      const env = await this.envelope<T[]>('GET', `${path}${sep}${new URLSearchParams({ perPage: '100', page: String(page) })}`);
      all.push(...env.data);
      if (!env.meta?.pageCount || page >= env.meta.pageCount) break;
    }
    return all;
  }

  private async maybe<T>(fn: () => Promise<T>): Promise<T | null> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof NotFound) return null;
      throw err;
    }
  }

  private async call<T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<T> {
    return (await this.envelope<T>(method, path, body)).data;
  }

  private async envelope<T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<PaystackEnvelope<T>> {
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
    return json;
  }
}
