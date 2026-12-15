import { ArrowLeftRight, CalendarClock, Hourglass, Landmark, ListFilter, ShieldAlert, ShoppingBag } from 'lucide-react';
import Link from 'next/link';
import { Suspense } from 'react';
import { ActivityList } from '@/components/activity';
import { BalanceCard } from '@/components/balance-card';
import { DevTools } from '@/components/forms';
import { Card, EmptyState, SectionHeader, Skeleton } from '@/components/ui';
import { me } from '@/lib/api';
import { greeting, longDate, relativeFuture } from '@/lib/dates';
import { formatMoney } from '@/lib/money';
import { devToolsEnabled } from '@/lib/session';

const ACTIONS = [
  { href: '/withdraw', label: 'Withdraw', icon: Landmark },
  { href: '/wallets#convert', label: 'Convert', icon: ArrowLeftRight },
  { href: '/payouts', label: 'Payouts', icon: Hourglass },
  { href: '/activity', label: 'Activity', icon: ListFilter },
];

export default function HomePage({ searchParams }: PageProps<'/'>) {
  return (
    <Suspense fallback={<HomeSkeleton />}>
      <Home searchParams={searchParams} />
    </Suspense>
  );
}

async function Home({ searchParams }: { searchParams: PageProps<'/'>['searchParams'] }) {
  const sp = await searchParams;
  const [vendor, { balances }, payouts, disputes] = await Promise.all([me.profile(), me.balances(), me.payouts(), me.disputes()]);
  const needsAnswer = disputes.data.filter((d) => d.status === 'open' && !d.response);
  const currencies = balances.length ? balances.map((b) => b.currency) : ['NGN'];
  const ccy = typeof sp.ccy === 'string' && currencies.includes(sp.ccy) ? sp.ccy : currencies.includes('NGN') ? 'NGN' : currencies[0]!;
  const balance = balances.find((b) => b.currency === ccy) ?? { currency: ccy, available: '0', pending: '0', owed: '0' };
  const [activity, earnings] = await Promise.all([me.activity({ limit: 6 }), me.earnings(ccy, 1)]);

  const thisMonth = earnings.months.at(-1);
  const earnedThisMonth = thisMonth && BigInt(thisMonth.net) > 0n ? thisMonth.net : null;
  const next = payouts.data.find((h) => h.status === 'pending' && h.currency === ccy);
  const nextTotal = payouts.data
    .filter((h) => h.status === 'pending' && h.currency === ccy && next && h.releaseAt.slice(0, 10) === next.releaseAt.slice(0, 10))
    .reduce((s, h) => s + BigInt(h.amount), 0n);

  return (
    <div className="space-y-6">
      <header>
        <p className="text-sm font-medium text-brand-700">{greeting()},</p>
        <h1 className="flex flex-wrap items-center gap-2 text-2xl font-extrabold tracking-tight">
          {vendor.name}
          {vendor.sandbox && (
            <span className="rounded-full bg-[#fff1e5] px-2.5 py-0.5 text-xs font-bold tracking-normal text-[#8a3b00]">Sandbox</span>
          )}
        </h1>
        {sp.welcome === 'sandbox' && vendor.sandbox && (
          <p role="status" className="mt-3 rounded-2xl bg-brand-50 px-4 py-3 text-sm text-brand-900 ring-1 ring-brand-200">
            Welcome to your sandbox store. It comes with two months of sample sales, payouts and withdrawals, all real ledger
            entries. Try <strong>Simulate a sale</strong>, then skip ahead to see it land.
          </p>
        )}
      </header>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1.25fr_1fr]">
        <div className="space-y-6">
          <BalanceCard balance={balance} currencies={currencies} earnedThisMonth={earnedThisMonth} />

          <nav aria-label="Quick actions" className="grid grid-cols-4 gap-2">
            {ACTIONS.map(({ href, label, icon: Icon }) => (
              <Link key={label} href={href} className="group flex flex-col items-center gap-2 rounded-2xl py-1 text-xs font-semibold text-ink">
                <span className="grid size-14 place-items-center rounded-2xl bg-white text-brand-700 shadow-[var(--shadow-card)] ring-1 ring-line transition group-hover:-translate-y-0.5 group-hover:ring-brand-300">
                  <Icon className="size-5" aria-hidden strokeWidth={2.2} />
                </span>
                {label}
              </Link>
            ))}
          </nav>

          {needsAnswer.length || BigInt(balance.owed) > 0n ? (
            <Link href="/disputes" className="block">
              <Card className="flex items-center gap-4 p-4 ring-[#f1d58a] transition hover:ring-[#e0b84a]">
                <span className="grid size-11 shrink-0 place-items-center rounded-2xl bg-[#fff4d6] text-warning-ink">
                  <ShieldAlert className="size-5" aria-hidden />
                </span>
                <div className="min-w-0 flex-1">
                  {needsAnswer.length ? (
                    <>
                      <p className="text-sm font-bold">
                        {needsAnswer.length === 1 ? 'A buyer’s bank is disputing a payment' : `${needsAnswer.length} payments are disputed`}
                      </p>
                      <p className="text-xs text-muted">Tell us what happened so we can answer the bank.</p>
                    </>
                  ) : (
                    <>
                      <p className="text-sm font-bold">You owe {formatMoney(balance.owed, ccy)}</p>
                      <p className="text-xs text-muted">From a lost dispute. Your next sales pay it off first.</p>
                    </>
                  )}
                </div>
              </Card>
            </Link>
          ) : null}

          {next ? (
            <Link href="/payouts" className="block">
              <Card className="flex items-center gap-4 p-4 transition hover:ring-brand-300">
                <span className="grid size-11 shrink-0 place-items-center rounded-2xl bg-brand-100 text-brand-700">
                  <CalendarClock className="size-5" aria-hidden />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-xs text-muted">Next payout {relativeFuture(next.releaseAt)}</p>
                  <p className="tabular text-lg font-bold">{formatMoney(nextTotal.toString(), ccy)}</p>
                </div>
                <p className="text-right text-xs text-subtle">{longDate(next.releaseAt)}</p>
              </Card>
            </Link>
          ) : null}
        </div>

        <div className="space-y-6">
          <Card className="p-5">
            <SectionHeader title="Recent activity" href="/activity" />
            {activity.data.length ? (
              <ActivityList items={activity.data} grouped={false} />
            ) : (
              <EmptyState icon={ShoppingBag} title="No activity yet" body="Sales show up here as soon as an order is delivered." />
            )}
          </Card>
          {devToolsEnabled() && <DevTools />}
        </div>
      </div>
    </div>
  );
}

function HomeSkeleton() {
  return (
    <div className="space-y-6">
      <div>
        <Skeleton className="h-4 w-28" />
        <Skeleton className="mt-2 h-7 w-48" />
      </div>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1.25fr_1fr]">
        <div className="space-y-6">
          <Skeleton className="h-52 rounded-3xl" />
          <div className="grid grid-cols-4 gap-2">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="mx-auto size-14 rounded-2xl" />
            ))}
          </div>
        </div>
        <Skeleton className="h-96 rounded-3xl" />
      </div>
    </div>
  );
}
