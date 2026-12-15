import { QueryClient, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import {
  type ActivityItem,
  api,
  ApiError,
  type AppNotification,
  type Balance,
  type Dispute,
  type EarningsMonth,
  type Limits,
  type Page,
  type PayoutHold,
  type PayoutScheduleState,
  type Profile,
  type Withdrawal,
} from './api';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      // Don't hammer the API on a definite answer (4xx); do retry flaky networks.
      retry: (count, err) => count < 2 && !(err instanceof ApiError && err.status >= 400 && err.status < 500),
    },
  },
});

export const keys = {
  me: ['me'] as const,
  balances: ['balances'] as const,
  activity: (direction?: string) => ['activity', direction ?? 'all'] as const,
  earnings: (ccy: string) => ['earnings', ccy] as const,
  payouts: ['payouts'] as const,
  withdrawals: ['withdrawals'] as const,
  limits: ['limits'] as const,
  payoutSchedule: ['payout-schedule'] as const,
  disputes: ['disputes'] as const,
  notifications: ['notifications'] as const,
};

/** After money moves, everything that shows money is stale. */
export function invalidateMoney() {
  return Promise.all(
    [keys.balances, ['activity'], ['earnings'], keys.payouts, keys.withdrawals, keys.limits, keys.notifications].map((queryKey) =>
      queryClient.invalidateQueries({ queryKey }),
    ),
  );
}

/** Verification level and withdrawal limits (what's left of them). */
export const useLimits = () => useQuery({ queryKey: keys.limits, queryFn: () => api.get<Limits>('/v1/me/limits') });

/** Automatic payouts: read-only here; they're turned on and off on the web, with an authenticator code. */
export const usePayoutSchedule = () =>
  useQuery({ queryKey: keys.payoutSchedule, queryFn: () => api.get<PayoutScheduleState>('/v1/me/payout-schedule') });

export const useDisputes = () =>
  useQuery({ queryKey: keys.disputes, queryFn: () => api.get<{ data: Dispute[] }>('/v1/me/disputes').then((r) => r.data) });

export const useProfile = () => useQuery({ queryKey: keys.me, queryFn: () => api.get<Profile>('/v1/me') });
export const useBalances = () =>
  useQuery({ queryKey: keys.balances, queryFn: () => api.get<{ balances: Balance[] }>('/v1/me/balances').then((r) => r.balances) });
export const useEarnings = (ccy: string) =>
  useQuery({ queryKey: keys.earnings(ccy), queryFn: () => api.get<{ months: EarningsMonth[] }>(`/v1/me/earnings?currency=${ccy}&months=6`).then((r) => r.months) });
export const usePayouts = () => useQuery({ queryKey: keys.payouts, queryFn: () => api.get<{ data: PayoutHold[] }>('/v1/me/payouts').then((r) => r.data) });
export const useWithdrawals = (opts: { poll?: boolean } = {}) =>
  useQuery({
    queryKey: keys.withdrawals,
    queryFn: () => api.get<{ data: Withdrawal[] }>('/v1/me/withdrawals').then((r) => r.data),
    // While a transfer is in flight, watch it land.
    refetchInterval: (q) => (opts.poll && q.state.data?.some((w) => ['funds_held', 'transfer_pending', 'unknown'].includes(w.status)) ? 4000 : false),
  });
export const useNotifications = () =>
  useQuery({
    queryKey: keys.notifications,
    queryFn: () => api.get<{ unread: number; data: AppNotification[] }>('/v1/me/notifications?limit=50'),
    refetchInterval: 30_000,
  });

export const useActivity = (direction?: 'in' | 'out', limit = 25) =>
  useInfiniteQuery({
    queryKey: keys.activity(direction),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const qs = new URLSearchParams({ limit: String(limit), ...(direction ? { direction } : {}), ...(pageParam ? { cursor: pageParam } : {}) });
      return api.get<Page<ActivityItem>>(`/v1/me/activity?${qs}`);
    },
    getNextPageParam: (last) => last.nextCursor,
  });

/** Primary currency: NGN if the vendor has it, else their first wallet. */
export const primaryCurrency = (balances: Balance[] | undefined) =>
  balances?.some((b) => b.currency === 'NGN') ? 'NGN' : (balances?.[0]?.currency ?? 'NGN');
