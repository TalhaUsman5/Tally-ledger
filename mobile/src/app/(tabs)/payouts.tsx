import { LinearGradient } from 'expo-linear-gradient';
import { Hourglass, ShieldCheck, Unlock } from 'lucide-react-native';
import { StyleSheet, View } from 'react-native';
import type { PayoutHold } from '@/lib/api';
import { longDate, relativeFuture, shortDate, useNow } from '@/lib/dates';
import { formatMoney, shortId } from '@/lib/money';
import { usePayouts, useProfile } from '@/lib/queries';
import { colors, floatShadow, radius, space } from '@/lib/theme';
import { Card, EmptyState, ErrorState, IconBadge, Meter, Row, Screen, SectionHeader, Skeleton, StatusPill, Text } from '@/ui';

export default function Payouts() {
  const q = usePayouts();
  const profile = useProfile();
  const now = useNow(30_000);
  const pending = q.data?.filter((h) => h.status === 'pending') ?? [];
  const released = q.data?.filter((h) => h.status === 'released') ?? [];
  const totals = new Map<string, bigint>();
  for (const h of pending) totals.set(h.currency, (totals.get(h.currency) ?? 0n) + BigInt(h.amount));
  const ordered = [...totals.entries()].sort(([a]) => (a === 'NGN' ? -1 : 1));
  const days = Math.round((profile.data?.payoutHoldSeconds ?? 604800) / 86400);
  const next = pending[0];

  return (
    <Screen refreshing={q.isRefetching} onRefresh={() => q.refetch()}>
      <View style={{ gap: 4 }}>
        <Text variant="title" accessibilityRole="header">
          Payouts
        </Text>
        <Text variant="caption" color={colors.muted}>
          Earnings wait out the refund window, then become yours to withdraw.
        </Text>
      </View>

      {q.isPending ? (
        <Skeleton height={180} />
      ) : q.isError ? (
        <ErrorState message={q.error.message} onRetry={() => q.refetch()} />
      ) : (
        <>
          <LinearGradient colors={[colors.brand700, colors.brand800, colors.brand950]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={[styles.hero, floatShadow]}>
            <Text variant="caption" color="rgba(255,255,255,0.75)">
              In your refund window · {pending.length} order{pending.length === 1 ? '' : 's'}
            </Text>
            <Text variant="display" color={colors.white} tabular adjustsFontSizeToFit numberOfLines={1}>
              {formatMoney((ordered[0]?.[1] ?? 0n).toString(), ordered[0]?.[0] ?? 'NGN')}
            </Text>
            {ordered.slice(1).map(([c, t]) => (
              <Text key={c} variant="label" color="rgba(255,255,255,0.85)" tabular>
                + {formatMoney(t.toString(), c)}
              </Text>
            ))}
            {next && (
              <View style={{ marginTop: space.lg, gap: 6 }}>
                <Meter light label="Progress to the next release" value={progress(next, now)} />
                <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                  <Text variant="tiny" color="rgba(255,255,255,0.75)">
                    Next release {relativeFuture(next.releaseAt)}
                  </Text>
                  <Text variant="tiny" color="rgba(255,255,255,0.75)">
                    {shortDate(next.releaseAt)}
                  </Text>
                </View>
              </View>
            )}
          </LinearGradient>

          <Card style={{ flexDirection: 'row', gap: space.md }}>
            <IconBadge icon={ShieldCheck} />
            <View style={{ flex: 1 }}>
              <Text variant="heading">Why the wait?</Text>
              <Text variant="caption" color={colors.muted} style={{ marginTop: 2 }}>
                Buyers can ask for a refund for {days} days after delivery. Holding your share until then means a refund never leaves you owing
                money. After that, it’s yours.
              </Text>
            </View>
          </Card>

          <Card>
            <SectionHeader title="Releasing soon" />
            {pending.length ? (
              pending.slice(0, 30).map((h) => <HoldRow key={h.id} hold={h} now={now} />)
            ) : (
              <EmptyState icon={Hourglass} title="Nothing waiting" body="When an order is delivered, your share waits here until its refund window closes." />
            )}
          </Card>

          <Card>
            <SectionHeader title="Released in the last 30 days" />
            {released.length ? (
              released.slice(0, 15).map((h) => (
                <Row key={h.id}>
                  <IconBadge icon={Unlock} tone="blue" />
                  <View style={{ flex: 1 }}>
                    <Text variant="label">Order #{shortId(h.orderId)}</Text>
                    <Text variant="caption" color={colors.subtle}>
                      Released {shortDate(h.releasedAt!)}
                    </Text>
                  </View>
                  <Text variant="label" tabular>
                    {formatMoney(h.amount, h.currency)}
                  </Text>
                </Row>
              ))
            ) : (
              <EmptyState icon={Unlock} title="No releases yet" body="Released earnings move to your available balance." />
            )}
          </Card>
        </>
      )}
    </Screen>
  );
}

const progress = (h: PayoutHold, now: number) => {
  const start = new Date(h.settledAt).getTime();
  return (now - start) / (new Date(h.releaseAt).getTime() - start);
};

function HoldRow({ hold, now }: { hold: PayoutHold; now: number }) {
  return (
    <View style={styles.hold}>
      <Row style={{ minHeight: 52 }}>
        <IconBadge icon={Hourglass} />
        <View style={{ flex: 1, gap: 3 }}>
          <Text variant="label">Order #{shortId(hold.orderId)}</Text>
          {hold.blockedByRefund ? <StatusPill tone="warning">Refund in progress</StatusPill> : (
            <Text variant="caption" color={colors.subtle}>
              Releases {longDate(hold.releaseAt)}
            </Text>
          )}
        </View>
        <Text variant="label" tabular>
          {formatMoney(hold.amount, hold.currency)}
        </Text>
      </Row>
      <View style={styles.holdMeter}>
        <Meter value={progress(hold, now)} label={`Refund window for order ${shortId(hold.orderId)}`} />
        <Text variant="tiny" color={colors.subtle} style={{ width: 82, textAlign: 'right' }}>
          {relativeFuture(hold.releaseAt)}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  hero: { borderRadius: radius.lg, padding: space.xl, gap: 4, overflow: 'hidden' },
  hold: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line, paddingBottom: space.md },
  holdMeter: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingLeft: 56 },
});
