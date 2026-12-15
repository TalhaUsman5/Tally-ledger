import 'server-only';

import { redirect } from 'next/navigation';
import { connection } from 'next/server';
import type { components } from './api-schema.gen';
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
    /** The X-Request-Id this call sent: the API logs it on every line about the request. */
    readonly requestId?: string,
  ) {
    super(message);
  }
}

type Credential = { kind: 'vendor' } | { kind: 'marketplace' } | { kind: 'none' };

export async function request<T>(
  cred: Credential,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
  idempotencyKey?: string,
  extraHeaders?: Record<string, string>,
): Promise<T> {
  // Every API call belongs to a live request, never to a prerendered page: the
  // answers are per-vendor and change by the second. Saying so before the
  // random request id keeps Next.js from prerendering (and failing the build).
  await connection();
  // Short enough to read out to support, and the key to the API's logs for this call.
  const requestId = `w${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const headers: Record<string, string> = { 'X-Request-Id': requestId, ...extraHeaders };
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
    throw new ApiError(res.status, json?.error?.code ?? 'error', json?.error?.message ?? `HTTP ${res.status}`, requestId);
  }
  return json as T;
}

const client = (cred: Credential) => ({
  get: <T>(path: string) => request<T>(cred, 'GET', path),
  post: <T>(path: string, body: unknown, idempotencyKey?: string, headers?: Record<string, string>) =>
    request<T>(cred, 'POST', path, body ?? {}, idempotencyKey, headers),
  put: <T>(path: string, body: unknown, headers?: Record<string, string>) => request<T>(cred, 'PUT', path, body ?? {}, undefined, headers),
  delete: <T>(path: string, headers?: Record<string, string>) => request<T>(cred, 'DELETE', path, undefined, undefined, headers),
});

export const asVendor = client({ kind: 'vendor' });
export const asMarketplace = client({ kind: 'marketplace' });
export const anonymous = client({ kind: 'none' });

// ---- Response types -----------------------------------------------------------
// Generated from the API's OpenAPI document (`npm run api:types` in the repo
// root), so a breaking API change fails this app's typecheck. Amounts are
// integer strings in minor units.

type Schemas = components['schemas'];
export type Vendor = Schemas['VendorProfileResponse'];
/** What the UI shows of a balance (pages also build zero balances for empty wallets). */
export type Balance = Pick<Schemas['BalanceResponse'], 'currency' | 'available' | 'pending'>;
export type ActivityItem = Schemas['ActivityItemResponse'];
export type EarningsMonth = Schemas['EarningsMonthResponse'];
export type PayoutHold = Schemas['PayoutHoldResponse'];
export type Withdrawal = Schemas['WithdrawalListItemResponse'];
/** As returned when a withdrawal is created (the list adds updatedAt). */
export type NewWithdrawal = Schemas['WithdrawalResponse'];
export type WithdrawalStatus = Withdrawal['status'];
export type Quote = Schemas['FxQuoteResponse'];
export type ReconReport = Schemas['ReconReportResponse'];
export type Order = Schemas['OrderResponse'];
export type TokenPairResponse = Schemas['TokenPairResponse'];
export type GoogleSignInResponse = Schemas['GoogleSignInResponse'];
export type PayoutAccount = Schemas['PayoutAccountResponse'];
export type Bank = Schemas['BankResponse'];
export type ResolvedAccount = Schemas['ResolvedAccountResponse'];
export type SecurityState = Schemas['SecurityStateResponse'];
export type AuthenticatorSetup = Schemas['AuthenticatorSetupResponse'];
export type RecoveryCodes = Schemas['RecoveryCodesResponse'];
export type StepUp = Schemas['StepUpResponse'];
export type Limits = Schemas['LimitsResponse'];
export type CurrencyLimit = Schemas['CurrencyLimitResponse'];
export type Statement = Schemas['StatementResponse'];
export type StatementLine = Schemas['StatementLineResponse'];
export type PayoutScheduleState = Schemas['PayoutScheduleStateResponse'];
export type PayoutRun = Schemas['PayoutRunResponse'];
export type Dispute = Schemas['VendorDisputeResponse'];

// ---- Typed reads ------------------------------------------------------------

/** The signed-in vendor's data. No vendor id anywhere: the token says who. */
export const me = {
  profile: () => asVendor.get<Vendor>('/v1/me'),
  balances: () => asVendor.get<Schemas['BalancesResponse']>('/v1/me/balances'),
  activity: (q: { currency?: string; direction?: string; cursor?: string; limit?: number } = {}) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== '') params.set(k, String(v));
    return asVendor.get<Schemas['ActivityPageResponse']>(`/v1/me/activity?${params}`);
  },
  earnings: (currency: string, months: number) =>
    asVendor.get<Schemas['EarningsResponse']>(`/v1/me/earnings?currency=${currency}&months=${months}`),
  payouts: () => asVendor.get<Schemas['PayoutsResponse']>('/v1/me/payouts'),
  withdrawals: () => asVendor.get<Schemas['WithdrawalListResponse']>('/v1/me/withdrawals'),
  payoutAccount: () => asVendor.get<Schemas['PayoutAccountStateResponse']>('/v1/me/payout-account'),
  banks: () => asVendor.get<Schemas['BankListResponse']>('/v1/banks'),
  security: () => asVendor.get<SecurityState>('/v1/security'),
  limits: () => asVendor.get<Limits>('/v1/me/limits'),
  payoutSchedule: () => asVendor.get<PayoutScheduleState>('/v1/me/payout-schedule'),
  disputes: () => asVendor.get<Schemas['VendorDisputeListResponse']>('/v1/me/disputes'),
  statement: (month: string, currency: string) =>
    asVendor.get<Statement>(`/v1/me/statements/${encodeURIComponent(month)}?currency=${encodeURIComponent(currency)}`),
};

export const platform = {
  recon: () => asMarketplace.get<ReconReport>('/v1/reconciliation'),
};
