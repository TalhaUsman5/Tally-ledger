import { LinearGradient } from 'expo-linear-gradient';
import { router } from 'expo-router';
import { ArrowLeftRight, Landmark } from 'lucide-react-native';
import { StyleSheet, View } from 'react-native';
import { CURRENCY_NAMES, formatMoney } from '@/lib/money';
import { useBalances } from '@/lib/queries';
import { colors, radius, space } from '@/lib/theme';
import { Button, Card, ErrorState, Row, Screen, SectionHeader, Skeleton, Text } from '@/ui';

const TILE: Record<string, [string, string]> = {
  NGN: ['#0f7a4c', '#23a86c'],
  USD: ['#1b64be', '#519ced'],
  GHS: ['#b4501a', '#f47230'],
  KES: ['#6a4ce2', '#9887ef'],
  ZAR: ['#0e5436', '#c99400'],
};

export default function Wallets() {
  const q = useBalances();
  const wallets = q.data?.length ? q.data : [{ currency: 'NGN', available: '0', pending: '0' }];
  return (
    <Screen refreshing={q.isRefetching} onRefresh={() => q.refetch()}>
      <View style={{ gap: 4 }}>
        <Text variant="title" accessibilityRole="header">
          Wallets
        </Text>
        <Text variant="caption" color={colors.muted}>
          One wallet per currency. Convert between them at a locked rate.
        </Text>
      </View>
      {q.isPending ? (
        <Skeleton height={220} />
      ) : q.isError ? (
        <ErrorState message={q.error.message} onRetry={() => q.refetch()} />
      ) : (
        <Card>
          <SectionHeader title="Your wallets" />
          {wallets.map((w) => (
            <Row key={w.currency} accessible accessibilityLabel={`${CURRENCY_NAMES[w.currency] ?? w.currency}: ${formatMoney(w.available, w.currency)} available, ${formatMoney(w.pending, w.currency)} pending`}>
              <LinearGradient colors={TILE[w.currency] ?? TILE.NGN!} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={styles.tile}>
                <Text variant="tiny" color={colors.white} style={{ fontSize: 12 }}>
                  {w.currency}
                </Text>
              </LinearGradient>
              <View style={{ flex: 1 }}>
                <Text variant="label">{CURRENCY_NAMES[w.currency] ?? w.currency}</Text>
                <Text variant="caption" color={colors.subtle} tabular>
                  {formatMoney(w.pending, w.currency)} pending
                </Text>
              </View>
              <View style={{ alignItems: 'flex-end' }}>
                <Text variant="heading" tabular>
                  {formatMoney(w.available, w.currency)}
                </Text>
                <Text variant="tiny" color={colors.subtle}>
                  available
                </Text>
              </View>
            </Row>
          ))}
          <View style={styles.note}>
            <Text variant="caption" color={colors.muted}>
              Each wallet is its own ledger account. A conversion posts in both currencies at once and each side balances on its own, so no
              money appears or disappears in the exchange.
            </Text>
          </View>
        </Card>
      )}
      <View style={{ gap: space.md }}>
        <Button title="Convert currency" icon={ArrowLeftRight} onPress={() => router.push('/convert')} />
        <Button title="Withdraw to bank" kind="secondary" icon={Landmark} onPress={() => router.push('/withdraw')} />
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  tile: { width: 46, height: 46, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  note: { backgroundColor: colors.canvas, borderRadius: radius.md, padding: space.md, marginTop: space.md },
});
