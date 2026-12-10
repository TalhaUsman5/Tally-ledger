import { API_URL } from './config';
import { secureStorage } from './secure-storage';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }

  /** No answer from the server (offline, timeout): the outcome is unknown. */
  get isNetwork() {
    return this.status === 0;
  }
}

export interface Tokens {
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
}

const TOKENS_KEY = 'tally.tokens';
const TIMEOUT_MS = 15_000;

let tokens: Tokens | null = null;
let refreshing: Promise<boolean> | null = null;
let onSessionEnded: (() => void) | null = null;

export const session = {
  async load(): Promise<boolean> {
    const raw = await secureStorage.get(TOKENS_KEY);
    tokens = raw ? (JSON.parse(raw) as Tokens) : null;
    return tokens !== null;
  },
  async save(next: Tokens): Promise<void> {
    tokens = { accessToken: next.accessToken, accessTokenExpiresAt: next.accessTokenExpiresAt, refreshToken: next.refreshToken };
    await secureStorage.set(TOKENS_KEY, JSON.stringify(tokens));
  },
  async clear(): Promise<void> {
    tokens = null;
    await secureStorage.remove(TOKENS_KEY);
  },
  get refreshToken() {
    return tokens?.refreshToken ?? null;
  },
  /** Called when the server ends the session (expired or revoked refresh token). */
  onEnded(cb: (() => void) | null) {
    onSessionEnded = cb;
  },
};

/**
 * Exactly one refresh at a time. Refresh tokens are single-use and reuse
 * revokes the whole sign-in, so two screens refreshing in parallel would log
 * the user out. Everyone waits on the same promise instead.
 */
function refreshOnce(): Promise<boolean> {
  refreshing ??= (async () => {
    const current = tokens?.refreshToken;
    if (!current) return false;
    try {
      const next = await raw<Tokens>('POST', '/v1/auth/refresh', { body: { refreshToken: current } });
      await session.save(next);
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        await session.clear();
        onSessionEnded?.();
      }
      return false;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

const expiresSoon = (t: Tokens) => Date.parse(t.accessTokenExpiresAt) - Date.now() < 30_000;

async function raw<T>(
  method: string,
  path: string,
  opts: { body?: unknown; idempotencyKey?: string; accessToken?: string } = {},
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(API_URL + path, {
      method,
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.accessToken ? { Authorization: `Bearer ${opts.accessToken}` } : {}),
        ...(opts.idempotencyKey ? { 'Idempotency-Key': opts.idempotencyKey } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'network_error', 'Can’t reach Tally right now. Check your connection.');
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 204) return undefined as T;
  const json = (await res.json().catch(() => null)) as { error?: { code: string; message: string; details?: Record<string, unknown> } } | null;
  if (!res.ok) {
    const e = json?.error;
    throw new ApiError(res.status, e?.code ?? 'error', e?.message ?? `Request failed (${res.status})`, e?.details);
  }
  return json as T;
}

/** Authenticated request: refreshes the access token when needed, once. */
async function request<T>(method: string, path: string, opts: { body?: unknown; idempotencyKey?: string } = {}): Promise<T> {
  if (tokens && expiresSoon(tokens)) await refreshOnce();
  if (!tokens) throw new ApiError(401, 'signed_out', 'Please sign in.');
  try {
    return await raw<T>(method, path, { ...opts, accessToken: tokens.accessToken });
  } catch (err) {
    if (err instanceof ApiError && err.status === 401 && err.code === 'invalid_token' && (await refreshOnce()) && tokens) {
      return raw<T>(method, path, { ...opts, accessToken: tokens.accessToken });
    }
    throw err;
  }
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body: unknown = {}, idempotencyKey?: string) => request<T>('POST', path, { body, idempotencyKey }),
  del: <T>(path: string, body?: unknown) => request<T>('DELETE', path, { body }),
  login: (email: string, password: string, device: string) =>
    raw<Tokens>('POST', '/v1/auth/login', { body: { email, password, device } }),
  logout: (refreshToken: string, pushToken?: string) =>
    raw<void>('POST', '/v1/auth/logout', { body: { refreshToken, ...(pushToken ? { pushToken } : {}) } }),
};

// ---- Types returned by /v1/me ----------------------------------------------------------

export interface Profile {
  id: string;
  name: string;
  paystackRecipientCode: string | null;
  createdAt: string;
  payoutHoldSeconds: number;
  commissionBps: number;
  role: string;
  userId: string;
  marketplace: string;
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

export interface Page<T> {
  data: T[];
  nextCursor: string | null;
}

export interface EarningsMonth {
  month: string;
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
  failureReason: string | null;
  createdAt: string;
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
}

export interface AppNotification {
  id: string;
  kind: string;
  title: string;
  body: string;
  data: { screen?: string; orderId?: string; withdrawalId?: string };
  read: boolean;
  createdAt: string;
}
