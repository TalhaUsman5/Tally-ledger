import { useMutation } from '@tanstack/react-query';
import { ShieldAlert, ShieldCheck } from 'lucide-react-native';
import { useState } from 'react';
import { StyleSheet, TextInput, View } from 'react-native';
import { api, type Balance, type Dispute } from '@/lib/api';
import { longDate } from '@/lib/dates';
import { formatMoney } from '@/lib/money';
import { keys, queryClient, useBalances, useDisputes } from '@/lib/queries';
import { colors, space } from '@/lib/theme';
import { bareInput, Button, Card, EmptyState, ErrorState, fieldFrame, Header, IconBadge, Notice, Screen, Skeleton, StatusPill, Text, useFieldFocus } from '@/ui';

/** Payments a buyer's bank is disputing, and the vendor's side of each story. */
export default function Disputes() {
  const q = useDisputes();
  const balances = useBalances();
  // The balances response carries what's owed too; the shared Balance type leaves it out.
  const owing: (Balance & { owed?: string })[] = balances.data ?? [];
  const owed = owing.flatMap((b) => (b.owed && BigInt(b.owed) > 0n ? [{ currency: b.currency, owed: b.owed }] : []));
  return (
    <Screen edges={['top', 'bottom']} refreshing={q.isRefetching} onRefresh={() => q.refetch()}>
      <Header title="Disputes" subtitle="When a buyer’s bank reverses a card payment" />
      {owed.map((b) => (
        <Notice key={b.currency} tone="warning">
          {`You owe ${formatMoney(b.owed, b.currency)} from a lost dispute. It comes out of your next sales as they’re paid out.`}
        </Notice>
      ))}
      {q.isPending ? (
        <Skeleton height={300} />
      ) : q.isError ? (
        <ErrorState message={q.error.message} onRetry={() => q.refetch()} />
      ) : q.data.length ? (
        q.data.map((d) => <DisputeCard key={d.id} d={d} />)
      ) : (
        <EmptyState icon={ShieldCheck} title="No disputes" body="If a buyer’s bank ever disputes a payment, it shows up here and we’ll let you know." />
      )}
    </Screen>
  );
}

function DisputeCard({ d }: { d: Dispute }) {
  const amount = formatMoney(d.amount, d.currency);
  const [tone, label] =
    d.status === 'won'
      ? (['good', 'Won'] as const)
      : d.status === 'lost'
        ? (['critical', 'Lost'] as const)
        : d.response
          ? (['pending', 'With the bank'] as const)
          : (['warning', 'Needs your answer'] as const);
  let body: string;
  if (d.status === 'won') body = 'The bank decided in your favour. The money set aside is yours again.';
  else if (d.status === 'lost') {
    body = BigInt(d.vendorPart) > 0n
      ? `The bank decided for the buyer. ${formatMoney(d.vendorPart, d.currency)} came out of your earnings${BigInt(d.debt) > 0n ? `, ${formatMoney(d.debt, d.currency)} of it from your next sales` : ''}.`
      : 'The bank decided for the buyer. The sale won’t be paid out.';
  } else if (d.response) body = 'The marketplace sent your answer to the bank. We’ll tell you what it decides.';
  else body = `${amount} is set aside until the bank decides.${d.dueAt ? ` Send your side by ${longDate(d.dueAt)}.` : ''}`;

  return (
    <Card style={{ gap: space.md }}>
      <View style={styles.head}>
        <IconBadge icon={ShieldAlert} tone="orange" />
        <View style={{ flex: 1, gap: 2 }}>
          <Text variant="heading">{amount}</Text>
          <Text variant="caption" color={colors.muted}>
            {`Opened ${longDate(d.createdAt)}${d.reason ? ` · ${d.reason}` : ''}`}
          </Text>
        </View>
        <StatusPill tone={tone}>{label}</StatusPill>
      </View>
      <Text variant="body" color={colors.muted}>
        {body}
      </Text>
      {d.status === 'open' && !d.response && <EvidenceForm d={d} />}
    </Card>
  );
}

function Field({ label, value, onChange, multiline, keyboardType }: { label: string; value: string; onChange(v: string): void; multiline?: boolean; keyboardType?: 'email-address' | 'phone-pad' }) {
  const focus = useFieldFocus();
  return (
    <View style={{ gap: 4 }}>
      <Text variant="caption" color={colors.muted}>
        {label}
      </Text>
      <View style={[styles.frame, fieldFrame(focus.focused)]}>
        <TextInput
          {...focus.focusProps}
          value={value}
          onChangeText={onChange}
          multiline={multiline}
          keyboardType={keyboardType}
          autoCapitalize={keyboardType === 'email-address' ? 'none' : 'sentences'}
          accessibilityLabel={label}
          placeholderTextColor={colors.subtle}
          style={[styles.input, multiline && { minHeight: 88, textAlignVertical: 'top' }, bareInput]}
        />
      </View>
    </View>
  );
}

function EvidenceForm({ d }: { d: Dispute }) {
  const e = d.evidence;
  const [name, setName] = useState(e?.customerName ?? '');
  const [email, setEmail] = useState(e?.customerEmail ?? '');
  const [details, setDetails] = useState(e?.serviceDetails ?? '');
  const [address, setAddress] = useState(e?.deliveryAddress ?? '');
  const send = useMutation({
    mutationFn: () =>
      api.put(`/v1/me/disputes/${d.id}/evidence`, {
        customerName: name.trim(),
        customerEmail: email.trim(),
        serviceDetails: details.trim(),
        ...(address.trim() ? { deliveryAddress: address.trim() } : {}),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: keys.disputes }),
  });
  const ready = name.trim().length >= 2 && /\S+@\S+\.\S+/.test(email.trim()) && details.trim().length >= 20;
  return (
    <View style={{ gap: space.md }}>
      <Field label="Buyer’s name" value={name} onChange={setName} />
      <Field label="Buyer’s email" value={email} onChange={setEmail} keyboardType="email-address" />
      <Field label="What was sold, and how it was delivered" value={details} onChange={setDetails} multiline />
      <Field label="Delivery address (optional)" value={address} onChange={setAddress} />
      {send.isError && <Notice tone="critical">{send.error.message}</Notice>}
      {send.isSuccess && <Notice tone="good">Sent to the marketplace. You can change it until they answer the bank.</Notice>}
      <Button title={e ? 'Update what I sent' : 'Send to the marketplace'} onPress={() => send.mutate()} loading={send.isPending} disabled={!ready} />
    </View>
  );
}

const styles = StyleSheet.create({
  head: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  frame: { borderRadius: 16, backgroundColor: colors.canvas, paddingVertical: 10 },
  input: { fontSize: 15, color: colors.ink },
});
