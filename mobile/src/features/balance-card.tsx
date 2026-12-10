import { LinearGradient } from 'expo-linear-gradient';
import { ArrowUpRight, Eye, EyeOff } from 'lucide-react-native';
import { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import type { Balance } from '@/lib/api';
import { formatMoney } from '@/lib/money';
import { colors, floatShadow, font, radius, space, TOUCH } from '@/lib/theme';
import { Text } from '@/ui';

/**
 * The screen's one hero number: what the vendor can withdraw now. Pending
 * (still in the refund window) sits underneath and is never added to it.
 */
export function BalanceCard({
  balance,
  currencies,
  onCurrency,
  earnedThisMonth,
}: {
  balance: Balance;
  currencies: string[];
  onCurrency(c: string): void;
  earnedThisMonth: string | null;
}) {
  const [hidden, setHidden] = useState(false);
  const mask = (s: string) => (hidden ? '••••••' : s);
  return (
    <LinearGradient colors={[colors.brand700, colors.brand800, colors.brand950]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={[styles.card, floatShadow]}>
      <View style={[styles.orb, { top: -40, right: -40, width: 180, height: 180 }]} />
      <View style={[styles.orb, { bottom: -90, right: -70, width: 240, height: 240 }]} />

      <View style={styles.top}>
        <Text variant="caption" color="rgba(255,255,255,0.75)">
          Available to withdraw
        </Text>
        {currencies.length > 1 && (
          <View style={styles.switcher} accessibilityRole="radiogroup" accessibilityLabel="Currency">
            {currencies.map((c) => {
              const active = c === balance.currency;
              return (
                <Pressable
                  key={c}
                  onPress={() => onCurrency(c)}
                  hitSlop={8}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: active }}
                  style={[styles.ccy, active && { backgroundColor: colors.white }]}
                >
                  <Text variant="tiny" color={active ? colors.brand900 : 'rgba(255,255,255,0.85)'} style={{ fontFamily: font.bold }}>
                    {c}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        )}
      </View>

      <View style={styles.amountRow}>
        <Text variant="display" color={colors.white} tabular adjustsFontSizeToFit numberOfLines={1} style={{ flexShrink: 1 }} accessibilityLabel={hidden ? 'Balance hidden' : undefined}>
          {mask(formatMoney(balance.available, balance.currency))}
        </Text>
        <Pressable
          onPress={() => setHidden((h) => !h)}
          accessibilityRole="button"
          accessibilityLabel={hidden ? 'Show balance' : 'Hide balance'}
          style={styles.eye}
        >
          {hidden ? <Eye size={18} color="rgba(255,255,255,0.8)" /> : <EyeOff size={18} color="rgba(255,255,255,0.8)" />}
        </Pressable>
      </View>

      {earnedThisMonth && (
        <View style={styles.earned}>
          <ArrowUpRight size={14} color={colors.white} />
          <Text variant="tiny" color={colors.white}>
            {mask(formatMoney(earnedThisMonth, balance.currency))} earned this month
          </Text>
        </View>
      )}

      <View style={{ marginTop: space.xl }}>
        <Text variant="tiny" color="rgba(255,255,255,0.65)">
          Pending · in refund window
        </Text>
        <Text variant="heading" color={colors.white} tabular style={{ fontSize: 18, marginTop: 2 }}>
          {mask(formatMoney(balance.pending, balance.currency))}
        </Text>
      </View>
    </LinearGradient>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: radius.lg, padding: space.xl, overflow: 'hidden' },
  orb: { position: 'absolute', borderRadius: 999, backgroundColor: 'rgba(255,255,255,0.05)' },
  top: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 32 },
  switcher: { flexDirection: 'row', gap: 2, backgroundColor: 'rgba(255,255,255,0.1)', borderRadius: radius.pill, padding: 3 },
  ccy: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: radius.pill },
  amountRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm, marginTop: space.sm },
  eye: { width: TOUCH, height: TOUCH, alignItems: 'center', justifyContent: 'center', borderRadius: TOUCH / 2 },
  earned: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    alignSelf: 'flex-start',
    backgroundColor: 'rgba(255,255,255,0.12)',
    borderRadius: radius.pill,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
});
