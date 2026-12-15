import { createHash, randomUUID } from 'node:crypto';
import { FAKE_PAYSTACK_SECRET } from '../config.js';
import { type FakeKind, type FakeStore, MemoryFakeStore } from './fake-store.js';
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

interface FakeTransfer {
  status: string;
  transferCode: string;
  amount: bigint;
}

interface FakeRefund {
  status: string;
  chargeReference: string;
  amount: bigint;
}

export interface FakeDispute {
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
 * Stand-in for Paystack, for local runs, tests and the demo. It keeps the
 * properties the design depends on: transfer references are unique, and
 * verify endpoints report the provider's view of the truth. It stores
 * Paystack's own status words and translates them with the real adapter's
 * functions, and checks webhooks with the real parser, so tests exercise the
 * translation too.
 *
 * Its state lives in a FakeStore (fake-store.ts): in memory by default, in
 * Postgres when the app runs it, so the API and the worker share one fake.
 * Injected faults stay in this process: they are for tests.
 */
export class FakePaystack implements PaymentProvider {
  readonly name = 'paystack';
  /**
   * Dispute, refund and settlement ids. Each fake starts somewhere random: test
   * files share a database, where these ids are unique; a clash is retried.
   */
  private nextId = 7_000_000_000 + Math.floor(Math.random() * 1_000_000) * 1_000;
  private readonly faults = new Map<Operation, Fault>();

  constructor(
    private readonly secretKey = FAKE_PAYSTACK_SECRET,
    readonly store: FakeStore = new MemoryFakeStore(),
  ) {}

  /** Makes the next call to `op` misbehave once. */
  injectFault(op: Operation, fault: Fault): void {
    this.faults.set(op, fault);
  }

  /** Simulates the buyer paying. Fees default to 1.5%, capped at 200000 minor units. */
  async completeCharge(reference: string, fees?: bigint): Promise<FakeCharge> {
    const charge = await this.store.change<FakeCharge>('charge', reference, (c) => {
      c.status = 'success';
      c.fees = fees ?? [(c.amount * 150n) / 10_000n, 200_000n].reduce((a, b) => (a < b ? a : b));
    });
    if (!charge) throw new Error(`fake paystack: no transaction ${reference}`);
    return charge;
  }

  /** Makes resolveAccount answer with this name for this account. */
  async registerAccount(bankCode: string, accountNumber: string, accountName: string): Promise<void> {
    await this.store.put('account', `${bankCode}:${accountNumber}`, { accountName });
  }

  /** Paystack's own words: success, failed, reversed, otp, ... */
  async setTransferStatus(reference: string, status: string): Promise<void> {
    const transfer = await this.store.change<FakeTransfer>('transfer', reference, (t) => {
      t.status = status;
    });
    if (!transfer) throw new Error(`fake paystack: no transfer ${reference}`);
  }

  /** Paystack's own words: processed, failed, needs-attention, ... */
  async setRefundStatus(refundId: string, status: string): Promise<void> {
    const refund = await this.store.change<FakeRefund>('refund', refundId, (r) => {
      r.status = status;
    });
    if (!refund) throw new Error(`fake paystack: no refund ${refundId}`);
  }

  /** The transfer as the fake holds it, or null: for tests. */
  transfer(reference: string): Promise<FakeTransfer | null> {
    return this.store.get<FakeTransfer>('transfer', reference);
  }

  /** The dispute as the fake holds it, evidence included, or null: for tests. */
  dispute(disputeId: string): Promise<FakeDispute | null> {
    return this.store.get<FakeDispute>('dispute', disputeId);
  }

  /** Records a settlement as if Paystack had paid it. Tests use it to make a break. */
  async addSettlement(settlement: ProviderSettlement): Promise<void> {
    await this.store.put('settlement', settlement.settlementId, settlement);
  }

  /** The buyer's bank disputes a paid charge. Returns the dispute's id. */
  async openDispute(chargeReference: string, opts: { amount?: bigint; reason?: string } = {}): Promise<string> {
    const charge = await this.store.get<FakeCharge>('charge', chargeReference);
    if (!charge || charge.status !== 'success') throw new Error(`fake paystack: no paid transaction ${chargeReference}`);
    return this.addWithNewId('dispute', {
      chargeReference,
      amount: opts.amount ?? charge.amount,
      currency: charge.currency,
      status: 'awaiting-merchant-feedback',
      resolution: null,
      category: opts.reason ?? 'fraud',
      dueAt: new Date(Date.now() + 7 * 86_400_000),
      evidence: null,
    } satisfies FakeDispute);
  }

  /** The bank decides: won (for the merchant) or lost (the buyer is refunded). */
  async resolveDispute(disputeId: string, outcome: 'won' | 'lost'): Promise<void> {
    const dispute = await this.store.change<FakeDispute>('dispute', disputeId, (d) => {
      d.status = 'resolved';
      d.resolution = outcome === 'won' ? 'declined' : 'merchant-accepted';
    });
    if (!dispute) throw new Error(`fake paystack: no dispute ${disputeId}`);
  }

  /**
   * Pays out what's due, as Paystack's daily settlement does: per marketplace
   * and currency, its paid charges less fees, less refunds and chargebacks paid
   * since. Something owed that the charges can't cover waits for a later day.
   * One settlement run at a time, across processes, so nothing is paid twice.
   */
  settle(on: string): Promise<ProviderSettlement[]> {
    return this.store.exclusive(async () => {
      type Group = { tenantId: string | null; currency: string; lines: ProviderSettlement['lines']; keys: string[] };
      const settled = new Set((await this.store.list('settled')).map((r) => r.id));
      const charges = new Map((await this.store.list<FakeCharge>('charge')).map((r) => [r.id, r.value]));
      const groups = new Map<string, Group>();
      const add = (charge: FakeCharge, key: string, line: ProviderSettlement['lines'][number]) => {
        if (settled.has(key)) return;
        const id = `${charge.tenantId}:${charge.currency}`;
        const g = groups.get(id) ?? { tenantId: charge.tenantId, currency: charge.currency, lines: [], keys: [] };
        g.lines.push(line);
        g.keys.push(key);
        groups.set(id, g);
      };
      for (const c of charges.values()) {
        if (c.status === 'success') add(c, `charge:${c.reference}`, { kind: 'charge', reference: c.reference, amount: c.amount, fees: c.fees });
      }
      for (const { id, value: r } of await this.store.list<FakeRefund>('refund')) {
        const c = charges.get(r.chargeReference);
        if (c && r.status === 'processed') add(c, `refund:${id}`, { kind: 'refund', reference: id, amount: r.amount, fees: 0n });
      }
      for (const { id, value: d } of await this.store.list<FakeDispute>('dispute')) {
        const c = charges.get(d.chargeReference);
        if (c && paystackDisputeState(d.status, d.resolution) === 'lost') add(c, `chargeback:${id}`, { kind: 'chargeback', reference: id, amount: d.amount, fees: 0n });
      }
      const made: ProviderSettlement[] = [];
      for (const g of groups.values()) {
        const amount = g.lines.reduce((sum, l) => sum + (l.kind === 'charge' ? l.amount - l.fees : -l.amount), 0n);
        if (amount <= 0n) continue;
        const settlement: Omit<ProviderSettlement, 'settlementId'> = { currency: g.currency, settledOn: on, state: 'paid', amount, lines: g.lines };
        const settlementId = await this.addWithNewId('settlement', settlement, (id) => ({ ...settlement, settlementId: id }));
        for (const k of g.keys) await this.store.put('settled', k, {});
        made.push({ ...settlement, settlementId });
      }
      return made;
    });
  }

  async initializeCharge(input: Parameters<PaymentProvider['initializeCharge']>[0]) {
    return this.withFault('initializeCharge', async () => {
      const added = await this.store.add('charge', input.reference, {
        reference: input.reference,
        status: 'abandoned',
        amount: input.amount,
        currency: input.currency,
        fees: 0n,
        tenantId: typeof input.metadata?.tenantId === 'string' ? input.metadata.tenantId : null,
      } satisfies FakeCharge);
      if (!added) throw new ProviderRejectedError('Duplicate Transaction Reference');
      const accessCode = randomUUID().slice(0, 12);
      return { authorizationUrl: `https://checkout.paystack.test/${accessCode}`, accessCode };
    });
  }

  async verifyCharge(reference: string): Promise<Charge | null> {
    const charge = await this.store.get<FakeCharge>('charge', reference);
    return charge ? { ...charge, state: paystackChargeState(charge.status), providerStatus: charge.status } : null;
  }

  async initiateTransfer(input: Parameters<PaymentProvider['initiateTransfer']>[0]): Promise<Transfer> {
    return this.withFault('initiateTransfer', async () => {
      const transfer: FakeTransfer = { status: 'pending', transferCode: `TRF_${randomUUID().slice(0, 10)}`, amount: input.amount };
      if (!(await this.store.add('transfer', input.reference, transfer))) throw new ProviderRejectedError('Duplicate Transfer Reference');
      return this.transferView(transfer);
    });
  }

  async verifyTransfer(reference: string): Promise<Transfer | null> {
    const transfer = await this.transfer(reference);
    return transfer ? this.transferView(transfer) : null;
  }

  async createRefund(input: Parameters<PaymentProvider['createRefund']>[0]): Promise<ProviderRefund> {
    return this.withFault('createRefund', async () => {
      const refundId = await this.addWithNewId('refund', { status: 'pending', chargeReference: input.chargeReference, amount: input.amount } satisfies FakeRefund);
      return { refundId, state: paystackRefundState('pending'), providerStatus: 'pending' };
    });
  }

  async fetchRefund(refundId: string): Promise<ProviderRefund | null> {
    const refund = await this.store.get<FakeRefund>('refund', refundId);
    return refund ? { refundId, state: paystackRefundState(refund.status), providerStatus: refund.status } : null;
  }

  async fetchDispute(disputeId: string): Promise<ProviderDispute | null> {
    const d = await this.dispute(disputeId);
    return d ? this.disputeView(disputeId, d) : null;
  }

  async respondToDispute(input: Parameters<PaymentProvider['respondToDispute']>[0]): Promise<ProviderDispute> {
    return this.withFault('respondToDispute', async () => {
      const d = await this.store.change<FakeDispute>('dispute', input.disputeId, (d) => {
        if (d.status === 'resolved' || d.status === 'archived') throw new ProviderRejectedError('Dispute has been resolved');
        if (input.decision === 'accept') {
          d.status = 'resolved';
          d.resolution = 'merchant-accepted';
        } else {
          if (!input.evidence) throw new ProviderRejectedError('Evidence is required');
          d.status = 'awaiting-bank-feedback';
          d.evidence = input.evidence;
        }
      });
      if (!d) throw new ProviderRejectedError('Dispute not found');
      return this.disputeView(input.disputeId, d);
    });
  }

  async listSettlements(input: { from: string; to: string }): Promise<ProviderSettlement[]> {
    return (await this.store.list<ProviderSettlement>('settlement')).map((r) => r.value).filter((s) => s.settledOn >= input.from && s.settledOn <= input.to);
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
    return this.withFault('resolveAccount', async () => {
      const registered = await this.store.get<{ accountName: string }>('account', `${input.bankCode}:${input.accountNumber}`);
      if (registered) return { accountName: registered.accountName };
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

  /** Stores a record under the next free id and returns the id. */
  private async addWithNewId(kind: FakeKind, value: object, withId: (id: string) => object = () => value): Promise<string> {
    for (;;) {
      const id = String(this.nextId++);
      if (await this.store.add(kind, id, withId(id))) return id;
    }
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

  private async withFault<T>(op: Operation, apply: () => Promise<T>): Promise<T> {
    const fault = this.faults.get(op);
    this.faults.delete(op);
    if (fault === 'unavailable') throw new ProviderUnavailableError(`fake ${op}: timeout`);
    if (fault === 'reject') throw new ProviderRejectedError(`fake ${op}: rejected`);
    const result = await apply();
    if (fault === 'lost_response') throw new ProviderUnavailableError(`fake ${op}: response lost`);
    return result;
  }
}
