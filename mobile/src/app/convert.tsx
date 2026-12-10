import { router } from 'expo-router';
import { ArrowDownUp } from 'lucide-react-native';
import { useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, StyleSheet, TextInput, View } from 'react-native';
import { api, ApiError, type Quote } from '@/lib/api';
import { useNow } from '@/lib/dates';
import { useIdempotencyKey } from '@/lib/idempotency';
import { formatMoney, parseMajorInput } from '@/lib/money';
import { invalidateMoney, useBalances } from '@/lib/queries';
import { colors, font, radius, space, TOUCH } from '@/lib/theme';
import { bareInput, Button, Card, Chip, Header, Notice, Screen, Text, fieldFrame, useFieldFocus } from '@/ui';

const CURRENCIES = ['NGN', 'USD', 'GHS', 'KES', 'ZAR'];

export default function Convert() {
  const balances = useBalances();
  const [from, setFrom] = useState('NGN');
  const [to, setTo] = useState('USD');
  const [amount, setAmount] = useState('');
  const amountFocus = useFieldFocus();
  // A quote belongs to the exact intent it was priced for; editing the form orphans it.
  const [priced, setPriced] = useState<{ quote: Quote; intent: string } | null>(null);
  const [busy, setBusy] = useState<'quote' | 'convert' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const key = useIdempotencyKey();

  const available = balances.data?.find((b) => b.currency === from)?.available ?? '0';
  const minor = parseMajorInput(amount, from);
  const intent = `${from}>${to}:${minor ?? ''}`;
  const quote = priced && (priced.intent === intent || done) ? priced.quote : null;
  const now = useNow(1000, !!quote && !done);
  const secondsLeft = quote ? Math.max(0, Math.round((Date.parse(quote.expiresAt) - now) / 1000)) : 0;


  async function getRate() {
    if (!minor) return;
    setBusy('quote');
    setError(null);
    try {
      const q = await api.post<Quote>('/v1/me/fx-quotes', { from, to, amount: minor });
      key.reset(); // a new quote is a new intent: its conversion gets its own key
      setPriced({ quote: q, intent });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Couldn’t get a rate.');
    } finally {
      setBusy(null);
    }
  }

  async function convert() {
    if (!quote) return;
    setBusy('convert');
    setError(null);
    try {
      await api.post<Quote>('/v1/me/fx-conversions', { quoteId: quote.id }, key.current());
      key.settle();
      setDone(true);
      void invalidateMoney();
    } catch (err) {
      key.settle(err);
      setError(
        err instanceof ApiError && err.code === 'quote_expired'
          ? 'That rate expired. Get a new one.'
          : err instanceof ApiError && (err.isNetwork || err.status >= 500)
            ? 'We couldn’t confirm. Tap convert again: it won’t convert twice.'
            : err instanceof ApiError
              ? err.message
              : 'Conversion failed.',
      );
    } finally {
      setBusy(null);
    }
  }

  return (
    <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={{ flex: 1 }}>
      <Screen edges={['top', 'bottom']} contentStyle={{ paddingBottom: space.xxl }}>
        <Header title="Convert" mode="close" subtitle="Lock a rate for 60 seconds, then convert" />
        {done && quote ? (
          <>
            <Notice tone="good">{`Converted ${formatMoney(quote.fromAmount, quote.fromCurrency)} to ${formatMoney(quote.toAmount, quote.toCurrency)}.`}</Notice>
            <Button title="Done" onPress={() => router.back()} />
          </>
        ) : (
          <>
            <CurrencyPicker label="From" value={from} onChange={(c) => (c === to ? (setTo(from), setFrom(c)) : setFrom(c))} />
            <View style={{ alignItems: 'center' }}>
              <Pressable
                onPress={() => {
                  setFrom(to);
                  setTo(from);
                }}
                accessibilityRole="button"
                accessibilityLabel="Swap currencies"
                style={styles.swap}
              >
                <ArrowDownUp size={20} color={colors.brand800} />
              </Pressable>
            </View>
            <CurrencyPicker label="To" value={to} onChange={(c) => (c === from ? (setFrom(to), setTo(c)) : setTo(c))} />

            <View>
              <Text variant="label" color={colors.muted}>
                Amount in {from}
              </Text>
              <TextInput
                {...amountFocus.focusProps}
                value={amount}
                onChangeText={setAmount}
                placeholder="0.00"
                placeholderTextColor={colors.subtle}
                keyboardType="decimal-pad"
                inputMode="decimal"
                accessibilityLabel={`Amount in ${from}`}
                style={[styles.amount, fieldFrame(amountFocus.focused), bareInput]}
              />
              <Text variant="caption" color={colors.subtle} style={{ marginTop: 6 }}>
                Available: {formatMoney(available, from)}
              </Text>
            </View>

            {quote ? (
              <Card style={{ gap: space.sm, borderWidth: 1, borderColor: colors.brand200, backgroundColor: colors.brand50 }}>
                <Rate label="You convert" value={formatMoney(quote.fromAmount, quote.fromCurrency)} />
                <Rate label="You get" value={formatMoney(quote.toAmount, quote.toCurrency)} big />
                <Text variant="caption" color={colors.muted}>
                  1 {quote.fromCurrency} = {quote.rate} {quote.toCurrency} · includes a 1% spread
                </Text>
                <Text variant="caption" color={secondsLeft ? colors.muted : colors.criticalInk} accessibilityLiveRegion="polite">
                  {secondsLeft ? `Rate locked for ${secondsLeft}s` : 'This rate expired.'}
                </Text>
                {secondsLeft ? (
                  <Button title="Convert" onPress={convert} loading={busy === 'convert'} />
                ) : (
                  <Button title="Get a new rate" kind="secondary" onPress={getRate} loading={busy === 'quote'} />
                )}
              </Card>
            ) : (
              <Button title="Get a rate" kind="secondary" onPress={getRate} loading={busy === 'quote'} disabled={!minor} />
            )}
            {error && <Notice tone="critical">{error}</Notice>}
          </>
        )}
      </Screen>
    </KeyboardAvoidingView>
  );
}

function CurrencyPicker({ label, value, onChange }: { label: string; value: string; onChange(c: string): void }) {
  return (
    <View style={{ gap: 6 }}>
      <Text variant="label" color={colors.muted}>
        {label}
      </Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: space.sm }} accessibilityRole="radiogroup" accessibilityLabel={`${label} currency`}>
        {CURRENCIES.map((c) => (
          <Chip key={c} label={c} selected={c === value} onPress={() => onChange(c)} />
        ))}
      </View>
    </View>
  );
}

function Rate({ label, value, big }: { label: string; value: string; big?: boolean }) {
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' }}>
      <Text variant="caption" color={colors.muted}>
        {label}
      </Text>
      <Text variant={big ? 'title' : 'heading'} tabular color={big ? colors.brand800 : colors.ink}>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  swap: {
    width: TOUCH,
    height: TOUCH,
    borderRadius: TOUCH / 2,
    backgroundColor: colors.brand50,
    borderWidth: 1,
    borderColor: colors.brand200,
    alignItems: 'center',
    justifyContent: 'center',
  },
  amount: {
    marginTop: 6,
    backgroundColor: colors.white,
    borderRadius: radius.md,
    minHeight: 64,
    fontFamily: font.extrabold,
    fontSize: 26,
    color: colors.ink,
  },
});
