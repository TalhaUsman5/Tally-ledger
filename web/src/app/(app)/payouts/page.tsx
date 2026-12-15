import { CalendarClock, Hourglass, ShieldCheck, Unlock } from 'lucide-react';
import type { Metadata } from 'next';
import { Suspense } from 'react';
import { Meter } from '@/components/charts';
import { AutoPayoutForm } from '@/components/forms';
import { Card, EmptyState, IconBadge, PageTitle, SectionHeader, Skeleton, StatusPill } from '@/components/ui';
import { me, type PayoutHold, type PayoutScheduleState } from '@/lib/api';
import { longDate, relativeFuture, shortDate } from '@/lib/dates';
import { formatMoney, shortId } from '@/lib/money';

export const metadata: Metadata = { title: 'Payouts' };

export default function PayoutsPage() {
  return (
    <>
      <PageTitle title="Payouts" subtitle="Earnings wait out the refund window, then become yours to withdraw." />
      <Suspense fallback={<PayoutsSkeleton />}>
        <Payouts />
      </Suspense>
    </>
  );
}

async function Payouts() {
  const [{ data }, vendor, schedule, security, { balances }] = await Promise.all([
    me.payouts(),
    me.profile(),
    me.payoutSchedule(),
    me.security(),
    me.balances(),
  ]);
  const pending = data.filter((h) => h.status === 'pending');
  const released = data.filter((h) => h.status === 'released');
  const windowDays = Math.round(vendor.payoutHoldSeconds / 86_400);

  const totals = new Map<string, bigint>();
  for (const h of pending) totals.set(h.currency, (totals.get(h.currency) ?? 0n) + BigInt(h.amount));
  const [primaryCcy, primaryTotal] = [...totals.entries()].sort((a) => (a[0] === 'NGN' ? -1 : 1))[0] ?? ['NGN', 0n];
  const next = pending[0];
  const now = requestTime();

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1fr_1.3fr]">
      <div className="space-y-5">
        <section className="card-money relative overflow-hidden rounded-3xl p-5 text-white shadow-[var(--shadow-float)]">
          <div className="flex items-center justify-between">
            <p className="text-sm text-white/75">In your refund window</p>
            <span className="rounded-full bg-white/10 px-2.5 py-1 text-[11px] font-bold">{pending.length} orders</span>
          </div>
          <p className="mt-2 text-4xl font-extrabold tracking-tight">{formatMoney(primaryTotal.toString(), primaryCcy)}</p>
          {[...totals.entries()]
            .filter(([c]) => c !== primaryCcy)
            .map(([c, t]) => (
              <p key={c} className="tabular text-sm font-semibold text-white/80">
                + {formatMoney(t.toString(), c)}
              </p>
            ))}
          {next && (
            <div className="mt-5 space-y-2">
              <Meter
                tone="light"
                label="Progress of the next release"
                value={(now - new Date(next.settledAt).getTime()) / (new Date(next.releaseAt).getTime() - new Date(next.settledAt).getTime())}
              />
              <p className="flex justify-between text-xs text-white/75">
                <span>Next release {relativeFuture(next.releaseAt)}</span>
                <span>{shortDate(next.releaseAt)}</span>
              </p>
            </div>
          )}
        </section>

        <AutoPayoutsCard
          state={schedule}
          currencies={balances.length ? balances.map((b) => b.currency) : ['NGN']}
          hasAuthenticator={security.authenticator !== null}
        />

        <Card className="p-5">
          <div className="flex gap-3">
            <span className="grid size-10 shrink-0 place-items-center rounded-2xl bg-brand-100 text-brand-700">
              <ShieldCheck className="size-5" aria-hidden />
            </span>
            <div>
              <h2 className="text-sm font-bold">Why the wait?</h2>
              <p className="mt-1 text-xs leading-relaxed text-muted">
                Buyers can ask for a refund for {windowDays} days after delivery. Holding your share until then means a refund never
                leaves you owing money: it simply comes out of the pending amount. After that, it’s yours.
              </p>
            </div>
          </div>
        </Card>
      </div>

      <div className="space-y-5">
        <Card className="p-5">
          <SectionHeader title="Releasing soon" />
          {pending.length ? (
            <ul className="divide-y divide-line/70">
              {pending.slice(0, 25).map((h) => (
                <HoldRow key={h.id} hold={h} now={now} />
              ))}
            </ul>
          ) : (
            <EmptyState icon={Hourglass} title="Nothing waiting" body="When an order is delivered, your share shows up here until its refund window closes." />
          )}
        </Card>

        <Card className="p-5">
          <SectionHeader title="Released in the last 30 days" />
          {released.length ? (
            <ul className="divide-y divide-line/70">
              {released.slice(0, 10).map((h) => (
                <li key={h.id} className="flex items-center gap-3 py-3">
                  <IconBadge icon={Unlock} tone="blue" />
                  <div className="flex-1">
                    <p className="text-sm font-semibold">Order #{shortId(h.orderId)}</p>
                    <p className="text-xs text-subtle">Released {shortDate(h.releasedAt!)}</p>
                  </div>
                  <p className="tabular text-sm font-bold">{formatMoney(h.amount, h.currency)}</p>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState icon={Unlock} title="No releases yet" body="Released earnings move to your available balance." />
          )}
        </Card>
      </div>
    </div>
  );
}

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** Why an automatic payout didn't go, in words. */
const SKIPPED: Record<string, string> = {
  below_minimum: 'Less than your minimum',
  payout_account_on_hold: 'Bank account recently changed',
  kyc_required: 'Identity not verified',
  missing_payout_destination: 'No payout bank account',
  withdrawal_limit_exceeded: 'Withdrawal limit already used',
  insufficient_funds: 'Nothing available',
  missed: 'Missed',
  schedule_removed: 'Turned off',
};

const runDay = (yyyyMmDd: string) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(`${yyyyMmDd}T12:00:00Z`));

function AutoPayoutsCard({ state, currencies, hasAuthenticator }: { state: PayoutScheduleState; currencies: string[]; hasAuthenticator: boolean }) {
  const s = state.schedule;
  const when = s ? (s.frequency === 'daily' ? 'Every day' : `Every ${WEEKDAYS[(s.weekday ?? 1) - 1]}`) : '';
  return (
    <Card className="p-5">
      <div className="mb-4 flex gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-2xl bg-brand-100 text-brand-700">
          <CalendarClock className="size-5" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="flex items-center gap-2 text-sm font-bold">
            Automatic payouts
            {s ? <StatusPill tone="good">On</StatusPill> : <StatusPill tone="neutral">Off</StatusPill>}
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-muted">
            {s
              ? `${when} at 9:00, if at least ${formatMoney(s.minAmount, s.currency)} is available. Next: ${longDate(state.nextRunAt!)}.`
              : 'Have your available balance sent to your bank on a schedule, instead of withdrawing by hand.'}
          </p>
        </div>
      </div>
      <AutoPayoutForm key={s?.updatedAt ?? 'off'} state={state} currencies={currencies} hasAuthenticator={hasAuthenticator} />
      {state.runs.length > 0 && (
        <ul className="mt-4 divide-y divide-line/70 border-t border-line/70">
          {state.runs.slice(0, 5).map((r) => (
            <li key={r.id} className="flex items-center justify-between py-2.5 text-xs">
              <span className="text-muted">{runDay(r.runOn)}</span>
              {r.status === 'paid' ? (
                <span className="tabular font-bold">{formatMoney(r.amount!, r.currency)} sent</span>
              ) : r.status === 'skipped' ? (
                <span className="text-subtle">Skipped · {SKIPPED[r.reason ?? ''] ?? r.reason}</span>
              ) : (
                <span className="text-subtle">In progress</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function HoldRow({ hold, now }: { hold: PayoutHold; now: number }) {
  const start = new Date(hold.settledAt).getTime();
  const end = new Date(hold.releaseAt).getTime();
  const refunded = BigInt(hold.refundedTotal) > 0n;
  return (
    <li className="py-3.5">
      <div className="flex items-center gap-3">
        <IconBadge icon={Hourglass} />
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-2 text-sm font-semibold">
            Order #{shortId(hold.orderId)}
            {hold.blockedByRefund && <StatusPill tone="warning">Refund in progress</StatusPill>}
            {!hold.blockedByRefund && refunded && <StatusPill tone="neutral">Partly refunded</StatusPill>}
          </p>
          <p className="truncate text-xs text-subtle">
            Releases {longDate(hold.releaseAt)} · {formatMoney(hold.settledAmount, hold.currency)} sale less {formatMoney(hold.commission, hold.currency)} commission
            {BigInt(hold.vat) > 0n && <> and {formatMoney(hold.vat, hold.currency)} VAT</>}
          </p>
        </div>
        <p className="tabular text-sm font-bold">{formatMoney(hold.amount, hold.currency)}</p>
      </div>
      <div className="mt-2.5 flex items-center gap-3 pl-14">
        <Meter value={(now - start) / (end - start)} label={`Refund window for order ${shortId(hold.orderId)}`} />
        <span className="w-20 shrink-0 text-right text-[11px] text-subtle">{relativeFuture(hold.releaseAt)}</span>
      </div>
    </li>
  );
}

function PayoutsSkeleton() {
  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1fr_1.3fr]">
      <div className="space-y-5">
        <Skeleton className="h-48 rounded-3xl" />
        <Skeleton className="h-28 rounded-3xl" />
      </div>
      <Skeleton className="h-[460px] rounded-3xl" />
    </div>
  );
}

/** The time this request is rendered at (Server Component: rendered once per request). */
function requestTime(): number {
  return new Date().getTime();
}
