import { StyleSheet, View } from 'react-native';
import type { Withdrawal } from '@/lib/api';
import { longDate, timeOfDay } from '@/lib/dates';
import { formatMoney, shortId } from '@/lib/money';
import { colors, space } from '@/lib/theme';
import { StatusPill, Text } from '@/ui';

const STEPS = ['Requested', 'Sent to bank', 'Paid out'];
const STEP: Record<Withdrawal['status'], number> = { funds_held: 0, transfer_pending: 1, unknown: 1, completed: 2, failed: -1, reversed: -1 };

export function withdrawalPill(status: Withdrawal['status']) {
  switch (status) {
    case 'completed':
      return <StatusPill tone="good">Paid out</StatusPill>;
    case 'failed':
      return <StatusPill tone="critical">Returned</StatusPill>;
    case 'reversed':
      return <StatusPill tone="critical">Reversed by bank</StatusPill>;
    case 'unknown':
      return <StatusPill tone="warning">Confirming</StatusPill>;
    default:
      return <StatusPill tone="pending">In progress</StatusPill>;
  }
}

/** One withdrawal and where it is on its way to the bank. */
export function WithdrawalRow({ w }: { w: Withdrawal }) {
  const step = STEP[w.status];
  return (
    <View style={styles.row}>
      <View style={styles.head}>
        <Text variant="heading" tabular>
          {formatMoney(w.amount, w.currency)}
        </Text>
        {withdrawalPill(w.status)}
      </View>
      <Text variant="caption" color={colors.subtle}>
        {longDate(w.createdAt)} · {timeOfDay(w.createdAt)} · Ref {shortId(w.id)}
      </Text>
      {step >= 0 ? (
        <View style={styles.steps} accessibilityLabel={`Progress: ${STEPS.slice(0, step + 1).join(', then ')}`}>
          {STEPS.map((label, i) => (
            <View key={label} style={{ flex: 1, gap: 6 }}>
              <View style={[styles.bar, { backgroundColor: i <= step ? colors.brand600 : colors.brand100 }]} />
              <Text variant="tiny" color={i <= step ? colors.ink : colors.subtle}>
                {label}
              </Text>
            </View>
          ))}
        </View>
      ) : (
        <View style={styles.returned}>
          <Text variant="caption" color={colors.muted}>
            {w.failureReason ? `${w.failureReason}. ` : ''}The money went straight back to your available balance.
          </Text>
        </View>
      )}
      {w.status === 'unknown' && (
        <Text variant="caption" color={colors.warningInk}>
          Paystack didn’t answer in time. Your money stays held, never lost, until we confirm the outcome.
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { paddingVertical: space.lg, gap: 6, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.line },
  head: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  steps: { flexDirection: 'row', gap: space.sm, marginTop: space.sm },
  bar: { height: 5, borderRadius: 3 },
  returned: { backgroundColor: colors.canvas, borderRadius: 12, padding: space.md, marginTop: 4 },
});
