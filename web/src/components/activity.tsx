import clsx from 'clsx';
import {
  ArrowLeftRight,
  Landmark,
  RotateCcw,
  ShoppingBag,
  Undo2,
  Unlock,
  type LucideIcon,
} from 'lucide-react';
import type { ActivityItem } from '@/lib/api';
import { dayKey, dayLabel, timeOfDay } from '@/lib/dates';
import { formatMoney, shortId } from '@/lib/money';
import { IconBadge } from './ui';

interface Describe {
  title: string;
  detail: string;
  icon: LucideIcon;
  tone: 'brand' | 'blue' | 'orange' | 'red' | 'gray';
  /** The amount to show and whether it changes the vendor's total. */
  amount: string;
  neutral?: boolean;
}

/** Turns a journal kind into words a vendor understands. */
export function describe(a: ActivityItem): Describe {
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

/** A sale itemised: what the buyer paid, then what the marketplace took. */
function saleDetail(a: ActivityItem, order: string): string {
  const b = a.breakdown;
  if (!b) return `${order} · in refund window`;
  const fees = [`${formatMoney(b.commission, a.currency)} commission`];
  if (BigInt(b.vat) > 0n) fees.push(`${formatMoney(b.vat, a.currency)} VAT`);
  return `${order} · ${formatMoney(b.gross, a.currency)} less ${fees.join(' and ')}`;
}

export function ActivityRow({ item }: { item: ActivityItem }) {
  const d = describe(item);
  const positive = BigInt(d.amount) > 0n;
  return (
    <li className="flex items-center gap-3 py-3">
      <IconBadge icon={d.icon} tone={d.tone} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold text-ink">{d.title}</p>
        <p className="truncate text-xs text-subtle" title={d.detail || undefined}>{d.detail || timeOfDay(item.effectiveAt)}</p>
      </div>
      <div className="text-right">
        <p
          className={clsx(
            'tabular text-sm font-bold',
            d.neutral ? 'text-muted' : positive ? 'text-good-ink' : 'text-ink',
          )}
        >
          {d.neutral ? formatMoney(d.amount, item.currency) : formatMoney(d.amount, item.currency, { sign: true })}
        </p>
        <p className="text-[11px] text-subtle">{d.neutral ? 'pending → available' : timeOfDay(item.effectiveAt)}</p>
      </div>
    </li>
  );
}

/** Rows grouped under "Today", "Yesterday", dates. */
export function ActivityList({ items, grouped = true }: { items: ActivityItem[]; grouped?: boolean }) {
  if (!grouped) {
    return (
      <ul className="divide-y divide-line/70">
        {items.map((item) => (
          <ActivityRow key={`${item.journalId}:${item.currency}`} item={item} />
        ))}
      </ul>
    );
  }
  const groups = new Map<string, ActivityItem[]>();
  for (const item of items) {
    const key = dayKey(item.effectiveAt);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return (
    <div className="space-y-4">
      {[...groups.values()].map((group) => (
        <div key={dayKey(group[0]!.effectiveAt)}>
          <h3 className="text-xs font-bold tracking-wide text-muted uppercase">{dayLabel(group[0]!.effectiveAt)}</h3>
          <ul className="divide-y divide-line/70">
            {group.map((item) => (
              <ActivityRow key={`${item.journalId}:${item.currency}`} item={item} />
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
