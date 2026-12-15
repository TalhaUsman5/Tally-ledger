import type { LucideIcon } from 'lucide-react-native';
import { ArrowLeftRight, Landmark, RotateCcw, ShoppingBag, Undo2, Unlock } from 'lucide-react-native';
import { View } from 'react-native';
import type { ActivityItem } from '@/lib/api';
import { timeOfDay } from '@/lib/dates';
import { formatMoney, shortId } from '@/lib/money';
import { colors } from '@/lib/theme';
import { IconBadge, Row, Text, type Tone } from '@/ui';

interface Described {
  title: string;
  detail: string;
  icon: LucideIcon;
  tone: Tone;
  amount: string;
  /** Moves money between the vendor's own balances (pending → available). */
  neutral?: boolean;
}

/** A sale itemised: what the buyer paid, then what the marketplace took. */
function saleDetail(a: ActivityItem, order: string): string {
  const b = a.breakdown;
  if (!b) return `${order} · in refund window`;
  const fees = [`${formatMoney(b.commission, a.currency)} commission`];
  if (BigInt(b.vat) > 0n) fees.push(`${formatMoney(b.vat, a.currency)} VAT`);
  return `${order} · ${formatMoney(b.gross, a.currency)} less ${fees.join(' and ')}`;
}

/** Journal kinds in words a vendor understands. Same mapping as the web dashboard. */
export function describe(a: ActivityItem): Described {
  const order = a.orderId ? `Order #${shortId(a.orderId)}` : '';
  switch (a.kind) {
    case 'order_settled':
      return { title: 'Sale', detail: saleDetail(a, order), icon: ShoppingBag, tone: 'brand', amount: a.net };
    case 'refund_initiated':
      return { title: 'Refund to buyer', detail: order, icon: RotateCcw, tone: 'orange', amount: a.net };
    case 'refund_failed':
      return { title: 'Refund reversed', detail: order, icon: Undo2, tone: 'brand', amount: a.net };
    case 'payout_released':
      return { title: 'Funds released', detail: `${order} · now withdrawable`, icon: Unlock, tone: 'blue', amount: a.availableDelta, neutral: true };
    case 'withdrawal_initiated':
      return { title: 'Withdrawal to bank', detail: a.withdrawalId ? `Ref ${shortId(a.withdrawalId)}` : '', icon: Landmark, tone: 'gray', amount: a.net };
    case 'withdrawal_failed':
      return { title: 'Withdrawal returned', detail: 'Bank transfer didn’t go through', icon: Undo2, tone: 'red', amount: a.net };
    case 'withdrawal_reversed':
      return { title: 'Bank returned funds', detail: 'Transfer reversed after payout', icon: Undo2, tone: 'red', amount: a.net };
    case 'fx_conversion':
      return { title: 'Currency conversion', detail: BigInt(a.net) < 0n ? `${a.currency} out` : `${a.currency} in`, icon: ArrowLeftRight, tone: 'blue', amount: a.net };
    default:
      return { title: a.kind.replace(/_/g, ' '), detail: '', icon: ShoppingBag, tone: 'gray', amount: a.net };
  }
}

export function ActivityRow({ item }: { item: ActivityItem }) {
  const d = describe(item);
  const positive = BigInt(d.amount) > 0n;
  const amount = formatMoney(d.amount, item.currency, { sign: !d.neutral });
  return (
    <Row accessible accessibilityLabel={`${d.title}, ${amount}${d.neutral ? ', pending to available' : ''}, ${d.detail}, ${timeOfDay(item.effectiveAt)}`}>
      <IconBadge icon={d.icon} tone={d.tone} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text variant="label" numberOfLines={1}>
          {d.title}
        </Text>
        <Text variant="caption" color={colors.subtle} numberOfLines={1}>
          {d.detail}
        </Text>
      </View>
      <View style={{ alignItems: 'flex-end' }}>
        <Text variant="label" tabular color={d.neutral ? colors.ink : positive ? colors.goodInk : colors.ink}>
          {amount}
        </Text>
        <Text variant="tiny" color={colors.subtle}>
          {d.neutral ? 'pending → available' : timeOfDay(item.effectiveAt)}
        </Text>
      </View>
    </Row>
  );
}
