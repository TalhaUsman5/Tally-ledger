import { randomUUID } from 'node:crypto';
import { FAKE_PAYSTACK_SECRET } from '../config.js';
import { parsePaystackWebhook, paystackChargeState, paystackRefundState, paystackTransferState } from './paystack.js';
import {
  type Charge,
  type PaymentProvider,
  type ProviderEvent,
  type ProviderRefund,
  ProviderRejectedError,
  ProviderUnavailableError,
  type Transfer,
} from './provider.js';

type Operation = 'initializeCharge' | 'initiateTransfer' | 'createRefund';

/**
 * - unavailable:   the request never reaches the provider (nothing happens)
 * - lost_response: the provider applies the request but the response is lost
 * - reject:        the provider refuses the request
 */
export type Fault = 'unavailable' | 'lost_response' | 'reject';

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
