import clsx from 'clsx';
import { ArrowLeft, BadgeCheck, Check, Landmark, X } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';
import { simulateTransfer } from '@/app/actions';
import { WithdrawForm } from '@/components/forms';
import { PayoutAccountCard } from '@/components/payout-account';
import { Card, EmptyState, PageTitle, SectionHeader, Skeleton, StatusPill } from '@/components/ui';
import { me, type Withdrawal } from '@/lib/api';
import { longDate, timeOfDay } from '@/lib/dates';
import { formatMoney, shortId } from '@/lib/money';
import { devToolsEnabled } from '@/lib/session';

export const metadata: Metadata = { title: 'Withdraw' };

export default function WithdrawPage() {
  return (
    <>
      <Link href="/" className="touch-target mb-3 inline-flex items-center gap-1 text-sm font-semibold text-muted hover:text-ink">
        <ArrowLeft className="size-4" aria-hidden /> Home
      </Link>
      <PageTitle title="Withdraw" subtitle="Move your available balance to your bank." />
      <Suspense
        fallback={
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <Skeleton className="h-96 rounded-3xl" />
            <Skeleton className="h-96 rounded-3xl" />
          </div>
        }
      >
        <Withdraw />
      </Suspense>
    </>
  );
}

async function Withdraw() {
  const [{ balances }, { data: withdrawals }, vendor, limits] = await Promise.all([
    me.balances(),
    me.withdrawals(),
    me.profile(),
    me.limits(),
  ]);
  const withdrawable = balances.length ? balances : [{ currency: 'NGN', available: '0', pending: '0' }];
  const allowance = Object.fromEntries(limits.currencies.map((l) => [l.currency, l.availableNow]));

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
      <Card className="p-5">
        <div className="mb-5">
          <PayoutAccountCard account={vendor.payoutAccount} />
        </div>
        {limits.kycTier === 0 ? (
          <div className="space-y-3 rounded-2xl bg-brand-50 p-4 ring-1 ring-brand-200">
            <BadgeCheck className="size-5 text-brand-800" aria-hidden />
            <p className="text-sm font-bold">Verify your identity to withdraw</p>
            <p className="text-xs text-muted">
              Your sales are safe in your balance. Before money leaves for a bank, we check that you are who you say, with your BVN. It takes a
              minute.
            </p>
            <Link
              href="/verification"
              className="inline-flex rounded-full bg-brand-800 px-5 py-3 text-sm font-bold text-white shadow-sm transition hover:bg-brand-900"
            >
              Verify now
            </Link>
          </div>
        ) : (
          <WithdrawForm balances={withdrawable} allowance={allowance} />
        )}
      </Card>

      <Card className="p-5">
        <SectionHeader title="Recent withdrawals" />
        {withdrawals.length ? (
          <ul className="divide-y divide-line/70">
            {withdrawals.slice(0, 8).map((w) => (
              <WithdrawalRow key={w.id} w={w} dev={devToolsEnabled()} />
            ))}
          </ul>
        ) : (
          <EmptyState icon={Landmark} title="No withdrawals yet" body="Your first payout to the bank will show up here." />
        )}
      </Card>
    </div>
  );
}

const STEPS = ['Requested', 'Sent to bank', 'Paid out'];

function stepOf(status: Withdrawal['status']): number {
  return { funds_held: 0, unknown: 1, transfer_pending: 1, completed: 2, failed: -1, reversed: -1 }[status];
}

function pill(status: Withdrawal['status']) {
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

function WithdrawalRow({ w, dev }: { w: Withdrawal; dev: boolean }) {
  const step = stepOf(w.status);
  const inFlight = w.status === 'transfer_pending' || w.status === 'funds_held' || w.status === 'unknown';
  return (
    <li className="py-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="flex items-center gap-2 text-sm font-semibold">
            {formatMoney(w.amount, w.currency)} {pill(w.status)}
          </p>
          <p className="mt-0.5 text-xs text-subtle">
            {longDate(w.createdAt)} · {timeOfDay(w.createdAt)} · Ref {shortId(w.id)}
          </p>
        </div>
      </div>

      {step >= 0 ? (
        <ol className="mt-3 grid grid-cols-3 gap-2" aria-label="Withdrawal progress">
          {STEPS.map((label, i) => (
            <li key={label} className="space-y-1.5">
              <div className={clsx('h-1.5 rounded-full', i <= step ? 'bg-brand-600' : 'bg-brand-100')} />
              <p className={clsx('text-[11px] font-semibold', i <= step ? 'text-ink' : 'text-subtle')}>
                {i <= step && <span className="sr-only">Done: </span>}
                {label}
              </p>
            </li>
          ))}
        </ol>
      ) : (
        <p className="mt-2 rounded-xl bg-canvas px-3 py-2 text-xs text-muted">
          {w.failureReason ?? 'The transfer didn’t complete.'} The money went straight back to your available balance.
        </p>
      )}

      {w.status === 'unknown' && (
        <p className="mt-2 text-xs text-warning-ink">
          Paystack didn’t answer in time. Your funds stay held, never released, until we confirm the outcome.
        </p>
      )}

      {dev && inFlight && (
        <form action={simulateTransfer} className="mt-3 flex gap-2">
          <input type="hidden" name="withdrawalId" value={w.id} />
          <button name="outcome" value="success" className="inline-flex items-center gap-1 rounded-full bg-brand-50 px-3 py-1.5 text-[11px] font-bold text-brand-800 ring-1 ring-brand-200 hover:bg-brand-100">
            <Check className="size-3" aria-hidden /> Bank accepts
          </button>
          <button name="outcome" value="failed" className="inline-flex items-center gap-1 rounded-full bg-white px-3 py-1.5 text-[11px] font-bold text-critical-ink ring-1 ring-[#f3c4c4] hover:bg-[#fdf2f2]">
            <X className="size-3" aria-hidden /> Bank rejects
          </button>
          <span className="self-center text-[10px] text-subtle">demo</span>
        </form>
      )}
    </li>
  );
}
