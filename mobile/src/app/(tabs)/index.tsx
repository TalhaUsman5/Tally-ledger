import { router } from 'expo-router';
import { ArrowLeftRight, Bell, CalendarClock, Landmark, ReceiptText } from 'lucide-react-native';
import { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { ActivityRow } from '@/features/activity';
import { BalanceCard } from '@/features/balance-card';
import { EarningsBars } from '@/features/earnings-bars';
import { useQuery } from '@tanstack/react-query';
import { api, type ActivityItem, type Page } from '@/lib/api';
import { greeting, relativeFuture, shortDate } from '@/lib/dates';
import { formatMoney } from '@/lib/money';
import { primaryCurrency, useBalances, useEarnings, useNotifications, usePayouts, useProfile } from '@/lib/queries';
import { colors, font, space, TOUCH } from '@/lib/theme';
import { Card, EmptyState, ErrorState, IconBadge, Screen, SectionHeader, Skeleton, Text } from '@/ui';

export default function Home() {
  const profile = useProfile();
  const balances = useBalances();
  const payouts = usePayouts();
  const notifications = useNotifications();
  const recent = useQuery({ queryKey: ['activity', 'recent'], queryFn: () => api.get<Page<ActivityItem>>('/v1/me/activity?limit=5') });
  const [picked, setPicked] = useState<string | null>(null);
  const ccy = picked ?? primaryCurrency(balances.data);
  const earnings = useEarnings(ccy);

  const refreshing = balances.isRefetching || recent.isRefetching;
  const refresh = () => Promise.all([balances.refetch(), payouts.refetch(), recent.refetch(), earnings.refetch(), notifications.refetch()]);

  if (balances.isError) return <Screen><ErrorState message={balances.error.message} onRetry={() => balances.refetch()} /></Screen>;

  const balance = balances.data?.find((b) => b.currency === ccy) ?? { currency: ccy, available: '0', pending: '0' };
  const thisMonth = earnings.data?.at(-1);
  const pendingHolds = payouts.data?.filter((h) => h.status === 'pending' && h.currency === ccy) ?? [];
  const next = pendingHolds[0];
  const nextTotal = next
    ? pendingHolds.filter((h) => h.releaseAt.slice(0, 10) === next.releaseAt.slice(0, 10)).reduce((s, h) => s + BigInt(h.amount), 0n)
    : 0n;
  const unread = notifications.data?.unread ?? 0;

  return (
    <Screen refreshing={refreshing} onRefresh={refresh}>
      <View style={styles.header}>
        <View style={{ flex: 1 }}>
          <Text variant="caption" color={colors.brand700}>
            {greeting()},
          </Text>
          <Text variant="title" numberOfLines={1}>
            {profile.data?.name ?? ' '}
          </Text>
        </View>
        <Pressable
          onPress={() => router.push('/notifications')}
          accessibilityRole="button"
          accessibilityLabel={unread ? `Notifications, ${unread} unread` : 'Notifications'}
          style={styles.bell}
        >
          <Bell size={22} color={colors.ink} />
          {unread > 0 && (
            <View style={styles.badge}>
              <Text variant="tiny" color={colors.white} style={{ fontSize: 10 }}>
                {unread > 9 ? '9+' : unread}
              </Text>
            </View>
          )}
        </Pressable>
      </View>

      {balances.isPending ? (
        <Skeleton height={210} />
      ) : (
        <BalanceCard
          balance={balance}
          currencies={balances.data.map((b) => b.currency)}
          onCurrency={setPicked}
          earnedThisMonth={thisMonth && BigInt(thisMonth.net) > 0n ? thisMonth.net : null}
        />
      )}

      <View style={styles.actions}>
        <QuickAction icon={Landmark} label="Withdraw" onPress={() => router.push('/withdraw')} />
        <QuickAction icon={ArrowLeftRight} label="Convert" onPress={() => router.push('/convert')} />
        <QuickAction icon={CalendarClock} label="Payouts" onPress={() => router.push('/payouts')} />
        <QuickAction icon={ReceiptText} label="History" onPress={() => router.push('/withdrawals')} />
      </View>

      {next && (
        <Pressable onPress={() => router.push('/payouts')} accessibilityRole="button">
          <Card style={styles.nextPayout}>
            <IconBadge icon={CalendarClock} />
            <View style={{ flex: 1 }}>
              <Text variant="caption" color={colors.muted}>
                Next payout {relativeFuture(next.releaseAt)}
              </Text>
              <Text variant="heading" tabular style={{ fontSize: 18 }}>
                {formatMoney(nextTotal.toString(), ccy)}
              </Text>
            </View>
            <Text variant="caption" color={colors.subtle}>
              {shortDate(next.releaseAt)}
            </Text>
          </Card>
        </Pressable>
      )}

      <Card>
        <SectionHeader title="Net earnings · 6 months" />
        {earnings.data ? <EarningsBars months={earnings.data} currency={ccy} /> : <Skeleton height={170} />}
      </Card>

      <Card>
        <SectionHeader title="Recent activity" action={{ label: 'See all', onPress: () => router.push('/activity') }} />
        {recent.isPending ? (
          <Skeleton height={200} />
        ) : recent.data?.data.length ? (
          recent.data.data.map((a) => <ActivityRow key={`${a.journalId}-${a.currency}`} item={a} />)
        ) : (
          <EmptyState icon={ReceiptText} title="No activity yet" body="Sales, payouts and withdrawals will show up here." />
        )}
      </Card>
    </Screen>
  );
}

function QuickAction({ icon: Icon, label, onPress }: { icon: typeof Landmark; label: string; onPress(): void }) {
  return (
    <Pressable onPress={onPress} accessibilityRole="button" style={({ pressed }) => [styles.action, pressed && { opacity: 0.7 }]}>
      <View style={styles.actionIcon}>
        <Icon size={22} color={colors.brand700} />
      </View>
      <Text variant="caption" style={{ fontFamily: font.semibold }}>
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  bell: { width: TOUCH + 4, height: TOUCH + 4, borderRadius: 24, backgroundColor: colors.white, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: colors.line },
  badge: {
    position: 'absolute',
    top: 6,
    right: 6,
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    paddingHorizontal: 4,
    backgroundColor: colors.critical,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actions: { flexDirection: 'row', justifyContent: 'space-between' },
  action: { alignItems: 'center', gap: 8, minWidth: 72 },
  actionIcon: {
    width: 58,
    height: 58,
    borderRadius: 18,
    backgroundColor: colors.white,
    borderWidth: 1,
    borderColor: colors.line,
    alignItems: 'center',
    justifyContent: 'center',
  },
  nextPayout: { flexDirection: 'row', alignItems: 'center', gap: space.md },
});
