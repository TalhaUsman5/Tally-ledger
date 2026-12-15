import { createHash, randomUUID } from 'node:crypto';
import { FAKE_PAYSTACK_SECRET } from '../config.js';
import { parsePaystackWebhook, paystackChargeState, paystackDisputeState, paystackRefundState, paystackTransferState } from './paystack.js';
import {
  type Bank,
  type Charge,
  type PaymentProvider,
  type DisputeEvidence,
  type ProviderDispute,
  type ProviderEvent,
  type ProviderRefund,
  type ProviderSettlement,
  ProviderRejectedError,
  ProviderUnavailableError,
  type Transfer,
} from './provider.js';

type Operation = 'initializeCharge' | 'initiateTransfer' | 'createRefund' | 'resolveAccount' | 'respondToDispute';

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
  /** Who it's for: the fake settles each marketplace's charges separately. */
  tenantId: string | null;
}

interface FakeDispute {
  chargeReference: string;
  amount: bigint;
  currency: string;
  /** Paystack's words: awaiting-merchant-feedback, awaiting-bank-feedback, resolved, archived. */
  status: string;
  resolution: string | null;
  category: string;
  dueAt: Date;
  evidence: DisputeEvidence | null;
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
  readonly disputes = new Map<string, FakeDispute>();
  /** Paid out so far, newest last. Tests may tamper with one to make a break. */
  readonly settlements: ProviderSettlement[] = [];
  /** Charges, refunds and lost disputes already in a settlement ('charge:<ref>', ...). */
  private readonly settled = new Set<string>();
  /**
   * Dispute and settlement ids. Each fake starts somewhere random: several
   * fakes (one per test file) share a database, where these ids are unique.
   */
  private nextId = 7_000_000_000 + Math.floor(Math.random() * 1_000_000) * 1_000;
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

  /** The buyer's bank disputes a paid charge. Returns the dispute's id. */
  openDispute(chargeReference: string, opts: { amount?: bigint; reason?: string } = {}): string {
    const charge = this.charges.get(chargeReference);
    if (!charge || charge.status !== 'success') throw new Error(`fake paystack: no paid transaction ${chargeReference}`);
    const id = String(this.nextId++);
    this.disputes.set(id, {
      chargeReference,
      amount: opts.amount ?? charge.amount,
      currency: charge.currency,
      status: 'awaiting-merchant-feedback',
      resolution: null,
      category: opts.reason ?? 'fraud',
      dueAt: new Date(Date.now() + 7 * 86_400_000),
      evidence: null,
    });
    return id;
  }

  /** The bank decides: won (for the merchant) or lost (the buyer is refunded). */
  resolveDispute(disputeId: string, outcome: 'won' | 'lost'): void {
    const dispute = this.disputes.get(disputeId);
    if (!dispute) throw new Error(`fake paystack: no dispute ${disputeId}`);
    dispute.status = 'resolved';
    dispute.resolution = outcome === 'won' ? 'declined' : 'merchant-accepted';
  }

  /**
   * Pays out what's due, as Paystack's daily settlement does: per marketplace
   * and currency, its paid charges less fees, less refunds and chargebacks paid
   * since. Something owed that the charges can't cover waits for a later day.
   */
  settle(on: string): ProviderSettlement[] {
    type Group = { tenantId: string | null; currency: string; lines: ProviderSettlement['lines']; keys: string[] };
    const groups = new Map<string, Group>();
    const add = (charge: FakeCharge, key: string, line: ProviderSettlement['lines'][number]) => {
      if (this.settled.has(key)) return;
      const id = `${charge.tenantId}:${charge.currency}`;
      const g = groups.get(id) ?? { tenantId: charge.tenantId, currency: charge.currency, lines: [], keys: [] };
      g.lines.push(line);
      g.keys.push(key);
      groups.set(id, g);
    };
    for (const c of this.charges.values()) {
      if (c.status === 'success') add(c, `charge:${c.reference}`, { kind: 'charge', reference: c.reference, amount: c.amount, fees: c.fees });
    }
    for (const [id, r] of this.refunds) {
      const c = this.charges.get(r.chargeReference);
      if (c && r.status === 'processed') add(c, `refund:${id}`, { kind: 'refund', reference: id, amount: r.amount, fees: 0n });
    }
    for (const [id, d] of this.disputes) {
      const c = this.charges.get(d.chargeReference);
      if (c && paystackDisputeState(d.status, d.resolution) === 'lost') add(c, `chargeback:${id}`, { kind: 'chargeback', reference: id, amount: d.amount, fees: 0n });
    }
    const made: ProviderSettlement[] = [];
    for (const g of groups.values()) {
      const amount = g.lines.reduce((sum, l) => sum + (l.kind === 'charge' ? l.amount - l.fees : -l.amount), 0n);
      if (amount <= 0n) continue;
      const settlement: ProviderSettlement = { settlementId: String(this.nextId++), currency: g.currency, settledOn: on, state: 'paid', amount, lines: g.lines };
      for (const k of g.keys) this.settled.add(k);
      this.settlements.push(settlement);
      made.push(settlement);
    }
    return made;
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
        tenantId: typeof input.metadata?.tenantId === 'string' ? input.metadata.tenantId : null,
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

  async fetchDispute(disputeId: string): Promise<ProviderDispute | null> {
    const d = this.disputes.get(disputeId);
    return d ? this.disputeView(disputeId, d) : null;
  }

  async respondToDispute(input: Parameters<PaymentProvider['respondToDispute']>[0]): Promise<ProviderDispute> {
    return this.withFault('respondToDispute', () => {
      const d = this.disputes.get(input.disputeId);
      if (!d) throw new ProviderRejectedError('Dispute not found');
      if (d.status === 'resolved' || d.status === 'archived') throw new ProviderRejectedError('Dispute has been resolved');
      if (input.decision === 'accept') {
        d.status = 'resolved';
        d.resolution = 'merchant-accepted';
      } else {
        if (!input.evidence) throw new ProviderRejectedError('Evidence is required');
        d.status = 'awaiting-bank-feedback';
        d.evidence = input.evidence;
      }
      return this.disputeView(input.disputeId, d);
    });
  }

  async listSettlements(input: { from: string; to: string }): Promise<ProviderSettlement[]> {
    return this.settlements
      .filter((s) => s.settledOn >= input.from && s.settledOn <= input.to)
      .map((s) => ({ ...s, lines: s.lines.map((l) => ({ ...l })) }));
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

  private disputeView(disputeId: string, d: FakeDispute): ProviderDispute {
    return {
      disputeId,
      chargeReference: d.chargeReference,
      amount: d.amount,
      currency: d.currency,
      state: paystackDisputeState(d.status, d.resolution),
      reason: d.category,
      dueAt: d.dueAt,
      providerStatus: d.resolution ? `${d.status}:${d.resolution}` : d.status,
    };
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
