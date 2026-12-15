import { createHash, randomUUID } from 'node:crypto';
import { FAKE_PAYSTACK_SECRET } from '../config.js';
import { parsePaystackWebhook, paystackChargeState, paystackRefundState, paystackTransferState } from './paystack.js';
import {
  type Bank,
  type Charge,
  type PaymentProvider,
  type ProviderEvent,
  type ProviderRefund,
  ProviderRejectedError,
  ProviderUnavailableError,
  type Transfer,
} from './provider.js';

type Operation = 'initializeCharge' | 'initiateTransfer' | 'createRefund' | 'resolveAccount';

/**
 * - unavailable:   the request never reaches the provider (nothing happens)
 * - lost_response: the provider applies the request but the response is lost
 * - reject:        the provider refuses the request
 */
export type Fault = 'unavailable' | 'lost_response' | 'reject';

/** Real Nigerian bank codes, so the fake's choices look like Paystack's. */
export const FAKE_BANKS: Bank[] = [
  { code: '044', name: 'Access Bank' },
  { code: '011', name: 'First Bank of Nigeria' },
  { code: '058', name: 'Guaranty Trust Bank' },
  { code: '999992', name: 'OPay Digital Services' },
  { code: '033', name: 'United Bank For Africa' },
  { code: '057', name: 'Zenith Bank' },
];

export const GIVEN = ['ADAEZE', 'BABATUNDE', 'CHIOMA', 'DAVID', 'EMEKA', 'FUNMILAYO', 'GRACE', 'HAUWA', 'IFEANYI', 'JUMOKE'];
export const FAMILY = ['ADEYEMI', 'BELLO', 'CHUKWU', 'DANJUMA', 'EZE', 'FASHOLA', 'GARBA', 'HASSAN', 'IBRAHIM', 'OKAFOR'];

interface FakeCharge {
  reference: string;
  status: string;
  amount: bigint;
  currency: string;
  fees: bigint;
}

/**
 * In-memory stand-in for Paystack, for local runs and tests. It keeps the
 * properties the design depends on: transfer references are unique, and
 * verify endpoints report the provider's view of the truth. It stores
 * Paystack's own status words and translates them with the real adapter's
 * functions, and checks webhooks with the real parser, so tests exercise the
 * translation too.
 */
export class FakePaystack implements PaymentProvider {
  readonly name = 'paystack';
  readonly charges = new Map<string, FakeCharge>();
  readonly transfers = new Map<string, { status: string; transferCode: string; amount: bigint }>();
  readonly refunds = new Map<string, { status: string; chargeReference: string; amount: bigint }>();
  /** bankCode:accountNumber -> holder's name, for accounts a test sets up. */
  readonly accounts = new Map<string, string>();
  private readonly faults = new Map<Operation, Fault>();

  constructor(private readonly secretKey = FAKE_PAYSTACK_SECRET) {}

  /** Makes the next call to `op` misbehave once. */
  injectFault(op: Operation, fault: Fault): void {
    this.faults.set(op, fault);
  }

  /** Simulates the buyer paying. Fees default to 1.5%, capped at 200000 minor units. */
  completeCharge(reference: string, fees?: bigint): FakeCharge {
    const charge = this.charges.get(reference);
    if (!charge) throw new Error(`fake paystack: no transaction ${reference}`);
    charge.status = 'success';
    charge.fees = fees ?? [(charge.amount * 150n) / 10_000n, 200_000n].reduce((a, b) => (a < b ? a : b));
    return charge;
  }

  /** Makes resolveAccount answer with this name for this account. */
  registerAccount(bankCode: string, accountNumber: string, accountName: string): void {
    this.accounts.set(`${bankCode}:${accountNumber}`, accountName);
  }

  /** Paystack's own words: success, failed, reversed, otp, ... */
  setTransferStatus(reference: string, status: string): void {
    const transfer = this.transfers.get(reference);
    if (!transfer) throw new Error(`fake paystack: no transfer ${reference}`);
    transfer.status = status;
  }

  /** Paystack's own words: processed, failed, needs-attention, ... */
  setRefundStatus(refundId: string, status: string): void {
    const refund = this.refunds.get(refundId);
    if (!refund) throw new Error(`fake paystack: no refund ${refundId}`);
    refund.status = status;
  }

  async initializeCharge(input: Parameters<PaymentProvider['initializeCharge']>[0]) {
    return this.withFault('initializeCharge', () => {
      if (this.charges.has(input.reference)) throw new ProviderRejectedError('Duplicate Transaction Reference');
      this.charges.set(input.reference, {
        reference: input.reference,
        status: 'abandoned',
        amount: input.amount,
        currency: input.currency,
        fees: 0n,
      });
      const accessCode = randomUUID().slice(0, 12);
      return { authorizationUrl: `https://checkout.paystack.test/${accessCode}`, accessCode };
    });
  }

  async verifyCharge(reference: string): Promise<Charge | null> {
    const charge = this.charges.get(reference);
    return charge ? { ...charge, state: paystackChargeState(charge.status), providerStatus: charge.status } : null;
  }

  async initiateTransfer(input: Parameters<PaymentProvider['initiateTransfer']>[0]): Promise<Transfer> {
    return this.withFault('initiateTransfer', () => {
      if (this.transfers.has(input.reference)) throw new ProviderRejectedError('Duplicate Transfer Reference');
      const transfer = { status: 'pending', transferCode: `TRF_${randomUUID().slice(0, 10)}`, amount: input.amount };
      this.transfers.set(input.reference, transfer);
      return this.transferView(transfer);
    });
  }

  async verifyTransfer(reference: string): Promise<Transfer | null> {
    const transfer = this.transfers.get(reference);
    return transfer ? this.transferView(transfer) : null;
  }

  async createRefund(input: Parameters<PaymentProvider['createRefund']>[0]): Promise<ProviderRefund> {
    return this.withFault('createRefund', () => {
      const refundId = String(Math.floor(Math.random() * 1e9));
      this.refunds.set(refundId, { status: 'pending', chargeReference: input.chargeReference, amount: input.amount });
      return { refundId, state: paystackRefundState('pending'), providerStatus: 'pending' };
    });
  }

  async fetchRefund(refundId: string): Promise<ProviderRefund | null> {
    const refund = this.refunds.get(refundId);
    return refund ? { refundId, state: paystackRefundState(refund.status), providerStatus: refund.status } : null;
  }

  async listBanks(currency: string): Promise<Bank[]> {
    return currency === 'NGN' ? FAKE_BANKS.map((b) => ({ ...b })) : [];
  }

  /**
   * Registered accounts answer with their name. Otherwise any 10-digit number
   * at a known bank has a made-up holder derived from the number, except ones
   * ending 0000, which don't exist.
   */
  async resolveAccount(input: { bankCode: string; accountNumber: string }) {
    return this.withFault('resolveAccount', () => {
      const registered = this.accounts.get(`${input.bankCode}:${input.accountNumber}`);
      if (registered) return { accountName: registered };
      if (!FAKE_BANKS.some((b) => b.code === input.bankCode)) return null;
      if (!/^\d{10}$/.test(input.accountNumber) || input.accountNumber.endsWith('0000')) return null;
      const d = input.accountNumber;
      return { accountName: `${GIVEN[Number(d[8])]} ${FAMILY[Number(d[9])]}` };
    });
  }

  async createRecipient(input: { name: string; bankCode: string; accountNumber: string; currency: string }) {
    // Like Paystack, the same account gets the same recipient code.
    const digest = createHash('sha256').update(`${input.bankCode}:${input.accountNumber}:${input.currency}`).digest('hex');
    return { recipientCode: `RCP_${digest.slice(0, 14)}` };
  }

  parseWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): ProviderEvent {
    return parsePaystackWebhook(rawBody, headers, this.secretKey);
  }

  private transferView(t: { status: string; transferCode: string }): Transfer {
    return { transferCode: t.transferCode, state: paystackTransferState(t.status), providerStatus: t.status };
  }

  private withFault<T>(op: Operation, apply: () => T): T {
    const fault = this.faults.get(op);
    this.faults.delete(op);
    if (fault === 'unavailable') throw new ProviderUnavailableError(`fake ${op}: timeout`);
    if (fault === 'reject') throw new ProviderRejectedError(`fake ${op}: rejected`);
    const result = apply();
    if (fault === 'lost_response') throw new ProviderUnavailableError(`fake ${op}: response lost`);
    return result;
  }
}
