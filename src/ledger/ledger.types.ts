export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';
export type BalanceMode = 'eager' | 'lazy';

export interface Account {
  id: string;
  tenantId: string;
  code: string;
  type: AccountType;
  currency: string;
  allowNegative: boolean;
  balanceMode: BalanceMode;
  createdAt: Date;
}

/** One leg of a journal: positive = debit, negative = credit, in minor units. */
export interface PostingLine {
  accountId: string;
  amount: bigint;
}

export interface Posting {
  id: bigint;
  accountId: string;
  currency: string;
  amount: bigint;
  balanceAfter: bigint | null;
  accountVersion: bigint | null;
  createdAt: Date;
}

export interface Journal {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  kind: string;
  reversesId: string | null;
  metadata: Record<string, unknown>;
  effectiveAt: Date;
  createdAt: Date;
  postings: Posting[];
}

export interface PostJournalInput {
  tenantId: string;
  /** Unique per tenant. Derive it from the business event, e.g. `charge:<reference>`. */
  idempotencyKey: string;
  kind: string;
  lines: PostingLine[];
  metadata?: Record<string, unknown>;
  effectiveAt?: Date;
  reversesId?: string;
}

export interface PostJournalResult {
  journal: Journal;
  /** True when the key was already used and the original journal is returned. */
  replayed: boolean;
}

/** Debit-normal accounts grow with debits; credit-normal accounts with credits. */
export function normalSign(type: AccountType): 1n | -1n {
  return type === 'asset' || type === 'expense' ? 1n : -1n;
}
