import { router } from 'expo-router';
import { Bell, CircleCheck, Landmark, RotateCcw, ShieldAlert, ShieldCheck, ShoppingBag, Undo2, Unlock } from 'lucide-react-native';
import { useEffect } from 'react';
import { View } from 'react-native';
import { api, type AppNotification } from '@/lib/api';
import { timeAgo } from '@/lib/dates';
import { keys, queryClient, useNotifications } from '@/lib/queries';
import { colors, space } from '@/lib/theme';
import { Card, EmptyState, ErrorState, Header, IconBadge, Row, Screen, Skeleton, Text, type Tone } from '@/ui';

const ICON: Record<string, { icon: typeof Bell; tone: Tone }> = {
  order_settled: { icon: ShoppingBag, tone: 'brand' },
  payout_released: { icon: Unlock, tone: 'blue' },
  refund_initiated: { icon: RotateCcw, tone: 'orange' },
  withdrawal_completed: { icon: CircleCheck, tone: 'brand' },
  withdrawal_failed: { icon: Undo2, tone: 'red' },
  withdrawal_reversed: { icon: Undo2, tone: 'red' },
  dispute_opened: { icon: ShieldAlert, tone: 'orange' },
  dispute_answered: { icon: ShieldAlert, tone: 'blue' },
  dispute_won: { icon: ShieldCheck, tone: 'brand' },
  dispute_lost: { icon: ShieldAlert, tone: 'red' },
};
const SCREENS: Record<string, string> = { home: '/', payouts: '/payouts', activity: '/activity', withdrawals: '/withdrawals', disputes: '/disputes' };

export default function Notifications() {
  const q = useNotifications();

  // Opening the feed reads it.
  useEffect(() => {
    if (!q.data?.unread) return;
    void api.post('/v1/me/notifications/read', {}).then(() => queryClient.invalidateQueries({ queryKey: keys.notifications }));
  }, [q.data?.unread]);

  return (
    <Screen edges={['top', 'bottom']} refreshing={q.isRefetching} onRefresh={() => q.refetch()}>
      <Header title="Notifications" />
      {q.isPending ? (
        <Skeleton height={300} />
      ) : q.isError ? (
        <ErrorState message={q.error.message} onRetry={() => q.refetch()} />
      ) : q.data.data.length ? (
        <Card>
          {q.data.data.map((n) => (
            <Item key={n.id} n={n} />
          ))}
        </Card>
      ) : (
        <EmptyState icon={Bell} title="All quiet" body="We’ll tell you about new sales, payouts and withdrawals here." />
      )}
    </Screen>
  );
}

function Item({ n }: { n: AppNotification }) {
  const { icon, tone } = ICON[n.kind] ?? { icon: Landmark, tone: 'gray' as Tone };
  const target = n.data.screen ? SCREENS[n.data.screen] : undefined;
  return (
    <Row onPress={target ? () => router.push(target as never) : undefined} accessibilityRole={target ? 'button' : undefined} style={{ alignItems: 'flex-start', paddingVertical: space.md }}>
      <IconBadge icon={icon} tone={tone} />
      <View style={{ flex: 1, gap: 2 }}>
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: space.sm }}>
          <Text variant="label" style={{ flex: 1 }}>
            {n.title}
          </Text>
          <Text variant="tiny" color={colors.subtle}>
            {timeAgo(n.createdAt)}
          </Text>
        </View>
        <Text variant="caption" color={colors.muted}>
          {n.body}
        </Text>
      </View>
      {!n.read && <View accessibilityLabel="Unread" style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors.brand600, marginTop: 6 }} />}
    </Row>
  );
}
