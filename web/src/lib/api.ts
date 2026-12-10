import 'server-only';

import { redirect } from 'next/navigation';
import { accessToken } from './session';

/**
 * Server-side client for the ledger API, two identities:
 *  - asVendor: the signed-in vendor's JWT. Everything about the vendor's money
 *    goes through /v1/me, so the API enforces whose data this is.
 *  - asMarketplace: the marketplace's API key, from the server environment and
 *    never sent to the browser. Only for what the marketplace itself does:
 *    checkout (the demo "simulate a sale") and platform health.
 */

const BASE = process.env.LEDGER_API_URL ?? 'http://localhost:3000';
const KEY = process.env.LEDGER_API_KEY ?? '';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type Credential = { kind: 'vendor' } | { kind: 'marketplace' } | { kind: 'none' };

export async function request<T>(
  cred: Credential,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  idempotencyKey?: string,
  extraHeaders?: Record<string, string>,
): Promise<T> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (cred.kind === 'vendor') headers.Authorization = `Bearer ${await accessToken()}`;
  if (cred.kind === 'marketplace') headers.Authorization = `Bearer ${KEY}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
      cache: 'no-store',
    });
  } catch {
    throw new ApiError(
      503,
      'api_unreachable',
      process.env.NODE_ENV === 'production'
        ? 'The ledger API isn’t responding. The free demo server sleeps when idle and takes about a minute to wake, so try again shortly.'
        : `Can't reach the ledger API at ${BASE}. Is it running?`,
    );
  }
  const json = await res.json().catch(() => null);
  // The proxy refreshes tokens ahead of expiry; a 401 here means the sign-in
  // itself ended (signed out elsewhere, account disabled, token reuse).
  if (res.status === 401 && cred.kind === 'vendor') redirect('/welcome?ended=1');
  if (!res.ok) {
    throw new ApiError(res.status, json?.error?.code ?? 'error', json?.error?.message ?? `HTTP ${res.status}`);
  }
  return json as T;
}

const client = (cred: Credential) => ({
  get: <T>(path: string) => request<T>(cred, 'GET', path),
  post: <T>(path: string, body: unknown, idempotencyKey?: string) => request<T>(cred, 'POST', path, body ?? {}, idempotencyKey),
});

export const asVendor = client({ kind: 'vendor' });
export const asMarketplace = client({ kind: 'marketplace' });
export const anonymous = client({ kind: 'none' });

// ---- Response types (amounts are integer strings in minor units) ----------

export interface Vendor {
  id: string;
  name: string;
  paystackRecipientCode: string | null;
  createdAt: string;
  payoutHoldSeconds: number;
  commissionBps: number;
  /** A self-serve demo store (Google sign-in), filled with sample history. */
  sandbox?: boolean;
}

export interface Balance {
  currency: string;
  available: string;
  pending: string;
}

export interface ActivityItem {
  journalId: string;
  kind: string;
  effectiveAt: string;
  currency: string;
  net: string;
  availableDelta: string;
  pendingDelta: string;
  orderId: string | null;
  withdrawalId: string | null;
  refundId: string | null;
  quoteId: string | null;
}

export interface EarningsMonth {
  month: string; // YYYY-MM
  orders: number;
  gross: string;
  commission: string;
  refunds: string;
  net: string;
}

export interface PayoutHold {
  id: string;
  orderId: string;
  currency: string;
  amount: string;
  settledAmount: string;
  refundedTotal: string;
  status: 'pending' | 'released';
  settledAt: string;
  releaseAt: string;
  releasedAt: string | null;
  blockedByRefund: boolean;
}

export type WithdrawalStatus = 'funds_held' | 'transfer_pending' | 'unknown' | 'completed' | 'failed' | 'reversed';

export interface Withdrawal {
  id: string;
  status: WithdrawalStatus;
  currency: string;
  amount: string;
  providerTransferCode: string | null;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Quote {
  id: string;
  fromCurrency: string;
  toCurrency: string;
  fromAmount: string;
  toAmount: string;
  rate: string;
  expiresAt: string;
  usedAt: string | null;
  journalId: string | null;
}

export interface ReconReport {
  ok: boolean;
  checkedAt: string;
  checks: { name: string; description: string; ok: boolean }[];
  openExceptions: unknown[];
}

// ---- Typed reads ------------------------------------------------------------

/** The signed-in vendor's data. No vendor id anywhere: the token says who. */
export const me = {
  profile: () => asVendor.get<Vendor & { marketplace: string }>('/v1/me'),
  balances: () => asVendor.get<{ balances: Balance[] }>('/v1/me/balances'),
  activity: (q: { currency?: string; direction?: string; cursor?: string; limit?: number } = {}) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== '') params.set(k, String(v));
    return asVendor.get<{ data: ActivityItem[]; nextCursor: string | null }>(`/v1/me/activity?${params}`);
  },
  earnings: (currency: string, months: number) =>
    asVendor.get<{ currency: string; months: EarningsMonth[] }>(`/v1/me/earnings?currency=${currency}&months=${months}`),
  payouts: () => asVendor.get<{ data: PayoutHold[] }>('/v1/me/payouts'),
  withdrawals: () => asVendor.get<{ data: Withdrawal[] }>('/v1/me/withdrawals'),
};

export const platform = {
  recon: () => asMarketplace.get<ReconReport>('/v1/reconciliation'),
};
