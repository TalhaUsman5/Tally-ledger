import { router } from 'expo-router';
import { Fingerprint, Landmark } from 'lucide-react-native';
import { useEffect, useMemo, useState } from 'react';
import { KeyboardAvoidingView, Platform, StyleSheet, TextInput, View } from 'react-native';
import { WithdrawalRow } from '@/features/withdrawal-row';
import { api, ApiError, payoutAccountLabel, type Withdrawal } from '@/lib/api';
import { biometricsAvailable, confirmWithBiometrics } from '@/lib/biometrics';
import { useIdempotencyKey } from '@/lib/idempotency';
import { formatMoney, parseMajorInput, toInputString } from '@/lib/money';
import { invalidateMoney, primaryCurrency, useBalances, useProfile, useWithdrawals } from '@/lib/queries';
import { colors, font, radius, space } from '@/lib/theme';
import { bareInput, Button, Card, Chip, Header, IconBadge, Notice, Screen, Skeleton, Text, fieldFrame, useFieldFocus } from '@/ui';

type Step = 'amount' | 'review' | 'done';

export default function Withdraw() {
  const balances = useBalances();
  const profile = useProfile();
  const [step, setStep] = useState<Step>('amount');
  const [picked, setPicked] = useState<string | null>(null);
  const [amount, setAmount] = useState('');
  const amountFocus = useFieldFocus();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Withdrawal | null>(null);
  const [bio, setBio] = useState(false);
  const key = useIdempotencyKey();

  const ccy = picked ?? primaryCurrency(balances.data);
  const available = balances.data?.find((b) => b.currency === ccy)?.available ?? '0';
  const minor = parseMajorInput(amount, ccy);
  const tooMuch = minor !== null && BigInt(minor) > BigInt(available);

  // A different amount or currency is a different intent: never reuse its key.
  useEffect(() => key.reset(), [ccy, minor, key]);
  useEffect(() => void biometricsAvailable().then(setBio), []);

  const fill = (pct: bigint) => setAmount(toInputString(((BigInt(available) * pct) / 100n).toString(), ccy));

  async function confirm() {
    if (!minor) return;
    setError(null);
    if (!(await confirmWithBiometrics(`Withdraw ${formatMoney(minor, ccy)}`))) {
      setError('Withdrawal not confirmed.');
      return;
    }
    setBusy(true);
    try {
      const w = await api.post<Withdrawal>('/v1/me/withdrawals', { currency: ccy, amount: minor }, key.current());
      key.settle();
      setResult(w);
      setStep('done');
      void invalidateMoney();
    } catch (err) {
      key.settle(err);
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
      <Screen edges={['top', 'bottom']} contentStyle={{ paddingBottom: space.xxl }}>
        <Header title="Withdraw" mode="close" subtitle="To your bank account, through Paystack" />
        {step === 'done' && result ? (
          <Done initial={result} />
        ) : balances.isPending ? (
          <Skeleton height={320} />
        ) : step === 'amount' ? (
          <>
            <Card style={styles.account}>
              <IconBadge icon={Landmark} />
              <View style={{ flex: 1 }}>
                <Text variant="label">{profile.data ? payoutAccountLabel(profile.data.payoutAccount) : '…'}</Text>
                <Text variant="caption" color={colors.subtle}>
                  {profile.data?.payoutAccount?.accountName ?? 'Your payout account'}
                </Text>
              </View>
            </Card>
            {profile.data?.payoutAccount?.onHold && (
              <Notice tone="warning">
                {`This bank account was added recently. For your safety, withdrawals to it start ${new Date(profile.data.payoutAccount.usableFrom).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' })}.`}
              </Notice>
            )}

            {(balances.data?.length ?? 0) > 1 && (
              <View style={styles.row} accessibilityRole="radiogroup" accessibilityLabel="Currency">
                {balances.data!.map((b) => (
                  <Chip key={b.currency} label={b.currency} selected={b.currency === ccy} onPress={() => setPicked(b.currency)} />
                ))}
              </View>
            )}

            <View>
              <Text variant="label" color={colors.muted}>
                Amount
              </Text>
              <View style={[styles.amountBox, fieldFrame(amountFocus.focused, tooMuch)]}>
                <Text variant="heading" color={colors.subtle}>
                  {ccy}
                </Text>
                <TextInput
                  {...amountFocus.focusProps}
                  value={amount}
                  onChangeText={setAmount}
                  placeholder="0.00"
                  placeholderTextColor={colors.subtle}
                  keyboardType="decimal-pad"
                  inputMode="decimal"
                  accessibilityLabel={`Amount in ${ccy}`}
                  style={[styles.amountInput, bareInput]}
                  autoFocus
                />
              </View>
              <Text variant="caption" color={tooMuch ? colors.criticalInk : colors.subtle} style={{ marginTop: 6 }}>
                {tooMuch ? `More than your available ${formatMoney(available, ccy)}` : `Available: ${formatMoney(available, ccy)}`}
              </Text>
            </View>

            <View style={styles.row}>
              {[
                ['25%', 25n],
                ['50%', 50n],
                ['Max', 100n],
              ].map(([label, pct]) => (
                <View key={label as string} style={{ flex: 1 }}>
                  <Chip label={label as string} onPress={() => fill(pct as bigint)} />
                </View>
              ))}
            </View>

            <Button title="Review" onPress={() => setStep('review')} disabled={!minor || tooMuch} />
          </>
        ) : (
          <>
            <Card style={{ gap: space.md }}>
              <Text variant="caption" color={colors.muted}>
                You’re sending
              </Text>
              <Text variant="display" tabular>
                {formatMoney(minor!, ccy)}
              </Text>
              <Line label="To" value={payoutAccountLabel(profile.data?.payoutAccount)} />
              <Line label="Fee" value="Free" />
              <Line label="Arrives" value="Usually within minutes" />
              <Line label="Left available" value={formatMoney((BigInt(available) - BigInt(minor!)).toString(), ccy)} />
            </Card>
            {error && <Notice tone="critical">{error}</Notice>}
            <Button title={bio ? 'Confirm with biometrics' : 'Confirm withdrawal'} icon={bio ? Fingerprint : undefined} onPress={confirm} loading={busy} />
            <Button title="Change amount" kind="ghost" onPress={() => setStep('amount')} disabled={busy} />
          </>
        )}
      </Screen>
    </KeyboardAvoidingView>
  );
}

/** Watches the withdrawal until the bank answers. */
function Done({ initial }: { initial: Withdrawal }) {
  const list = useWithdrawals({ poll: true });
  const w = useMemo(() => list.data?.find((x) => x.id === initial.id) ?? initial, [list.data, initial]);
  return (
    <>
      <Notice tone="good">Withdrawal requested. We’ll notify you when it lands.</Notice>
      <Card>
        <WithdrawalRow w={w} />
      </Card>
      <Button title="Done" onPress={() => router.back()} />
    </>
  );
}

function Line({ label, value }: { label: string; value: string }) {
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: space.md }}>
      <Text variant="caption" color={colors.muted}>
        {label}
      </Text>
      <Text variant="label" style={{ flexShrink: 1, textAlign: 'right' }}>
        {value}
      </Text>
    </View>
  );
}

function explain(err: unknown): string {
  if (!(err instanceof ApiError)) return 'Something went wrong. Please try again.';
  if (err.isNetwork || err.status >= 500 || err.code === 'request_in_progress') {
    // The request may have gone through. Retrying reuses the same key, so it can't pay twice.
    return 'We couldn’t confirm the withdrawal. Tap confirm again: you won’t be paid out twice.';
  }
  switch (err.code) {
    case 'insufficient_funds':
      return 'That’s more than your available balance.';
    case 'rate_limited':
      return 'You’ve made a lot of withdrawals in the last hour. Please try again later.';
    default:
      return err.message;
  }
}

const styles = StyleSheet.create({
  account: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  row: { flexDirection: 'row', gap: space.sm },
  amountBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.md,
    backgroundColor: colors.white,
    borderRadius: radius.md,
    marginTop: 6,
    minHeight: 68,
  },
  amountInput: { flex: 1, minWidth: 0, fontFamily: font.extrabold, fontSize: 30, color: colors.ink, paddingVertical: space.md },
});
