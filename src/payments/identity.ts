import { createHash } from 'node:crypto';
import { FAMILY, GIVEN } from './paystack.fake.js';

/** A person as an identity registry (BVN, in Nigeria) records them. */
export interface IdentityRecord {
  firstName: string;
  middleName: string | null;
  lastName: string;
  /** The provider's reference for this lookup, for disputes. */
  reference: string;
}

/**
 * Identity checks (KYC). Real ones go through a verification company (Smile ID,
 * Dojah, Prembly, ...) under a data-processing agreement; none is wired up here,
 * so live mode has no provider and identity checks are refused, not faked.
 */
export interface IdentityProvider {
  readonly name: string;
  /** Who a BVN belongs to, or null if there is no such BVN. */
  lookupBvn(bvn: string): Promise<IdentityRecord | null>;
}

export const IDENTITY_PROVIDER = Symbol('IDENTITY_PROVIDER');

/**
 * The demo's registry. A BVN ending in the same two digits as a fake bank account
 * belongs to the same person (see FakePaystack.resolveAccount), so a visitor can
 * pass the check; BVNs ending 0000 don't exist. Tests register exact answers.
 */
export class FakeIdentity implements IdentityProvider {
  readonly name = 'fake';
  private readonly registered = new Map<string, IdentityRecord | null>();

  register(bvn: string, person: { firstName: string; middleName?: string; lastName: string } | null): void {
    this.registered.set(bvn, person ? { middleName: null, ...person, reference: ref(bvn) } : null);
  }

  async lookupBvn(bvn: string): Promise<IdentityRecord | null> {
    if (this.registered.has(bvn)) return this.registered.get(bvn)!;
    if (!/^\d{11}$/.test(bvn) || bvn.endsWith('0000')) return null;
    return { firstName: GIVEN[Number(bvn[9])]!, middleName: null, lastName: FAMILY[Number(bvn[10])]!, reference: ref(bvn) };
  }
}

const ref = (bvn: string) => `IDV_${createHash('sha256').update(bvn).digest('hex').slice(0, 16)}`;
