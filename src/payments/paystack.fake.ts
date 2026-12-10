import { randomUUID } from 'node:crypto';
import {
  type PaystackClient,
  ProviderRejectedError,
  ProviderUnavailableError,
  type VerifiedCharge,
} from './paystack.types.js';

type Operation = 'initializeTransaction' | 'initiateTransfer' | 'createRefund';

/**
 * - unavailable:   the request never reaches the provider (nothing happens)
 * - lost_response: the provider applies the request but the response is lost
 * - reject:        the provider refuses the request
 */
export type Fault = 'unavailable' | 'lost_response' | 'reject';

/**
 * In-memory stand-in for Paystack, for local runs and tests. It keeps the
 * properties the design depends on: transfer references are unique, and
 * verify endpoints report the provider's view of the truth.
 */
export class FakePaystackClient implements PaystackClient {
  readonly charges = new Map<string, VerifiedCharge>();
  readonly transfers = new Map<string, { status: string; transferCode: string; amount: bigint }>();
  readonly refunds = new Map<string, { status: string; transactionReference: string; amount: bigint }>();
  private readonly faults = new Map<Operation, Fault>();

  /** Makes the next call to `op` misbehave once. */
  injectFault(op: Operation, fault: Fault): void {
    this.faults.set(op, fault);
  }

  /** Simulates the buyer paying. Fees default to 1.5%, capped at 200000 minor units. */
  completeCharge(reference: string, fees?: bigint): VerifiedCharge {
    const charge = this.charges.get(reference);
    if (!charge) throw new Error(`fake paystack: no transaction ${reference}`);
    charge.status = 'success';
    charge.fees = fees ?? [(charge.amount * 150n) / 10_000n, 200_000n].reduce((a, b) => (a < b ? a : b));
    return charge;
  }

  setTransferStatus(reference: string, status: 'success' | 'failed' | 'reversed'): void {
    const transfer = this.transfers.get(reference);
    if (!transfer) throw new Error(`fake paystack: no transfer ${reference}`);
    transfer.status = status;
  }

  setRefundStatus(refundId: string, status: 'processed' | 'failed'): void {
    const refund = this.refunds.get(refundId);
    if (!refund) throw new Error(`fake paystack: no refund ${refundId}`);
    refund.status = status;
  }

  async initializeTransaction(input: Parameters<PaystackClient['initializeTransaction']>[0]) {
    return this.withFault('initializeTransaction', () => {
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

  async verifyTransaction(reference: string) {
    const charge = this.charges.get(reference);
    return charge ? { ...charge } : null;
  }

  async initiateTransfer(input: Parameters<PaystackClient['initiateTransfer']>[0]) {
    return this.withFault('initiateTransfer', () => {
      if (this.transfers.has(input.reference)) throw new ProviderRejectedError('Duplicate Transfer Reference');
      const transfer = { status: 'pending', transferCode: `TRF_${randomUUID().slice(0, 10)}`, amount: input.amount };
      this.transfers.set(input.reference, transfer);
      return { transferCode: transfer.transferCode, status: transfer.status };
    });
  }

  async verifyTransfer(reference: string) {
    const transfer = this.transfers.get(reference);
    return transfer ? { status: transfer.status, transferCode: transfer.transferCode } : null;
  }

  async createRefund(input: Parameters<PaystackClient['createRefund']>[0]) {
    return this.withFault('createRefund', () => {
      const refundId = String(Math.floor(Math.random() * 1e9));
      this.refunds.set(refundId, {
        status: 'pending',
        transactionReference: input.transactionReference,
        amount: input.amount,
      });
      return { refundId, status: 'pending' };
    });
  }

  async fetchRefund(refundId: string) {
    const refund = this.refunds.get(refundId);
    return refund ? { status: refund.status } : null;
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
