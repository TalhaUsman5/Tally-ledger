import clsx from 'clsx';
import { ArrowLeft, BadgeCheck, Building2, CircleDashed } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';
import { BvnForm } from '@/components/forms';
import { Card, PageTitle, SectionHeader, Skeleton } from '@/components/ui';
import { me, type CurrencyLimit } from '@/lib/api';
import { formatMoney } from '@/lib/money';

export const metadata: Metadata = { title: 'Verification' };

export default function VerificationPage() {
  return (
    <>
      <Link href="/profile" className="touch-target mb-3 inline-flex items-center gap-1 text-sm font-semibold text-muted hover:text-ink">
        <ArrowLeft className="size-4" aria-hidden /> Profile
      </Link>
      <PageTitle title="Verification" subtitle="How much you can withdraw depends on how well we know you." />
      <Suspense fallback={<Skeleton className="h-96 rounded-3xl" />}>
        <Verification />
      </Suspense>
    </>
  );
}

const LEVELS = [
  { tier: 0, icon: CircleDashed, title: 'Level 0: not verified', body: 'You can sell and see your earnings, but not withdraw.' },
  { tier: 1, icon: BadgeCheck, title: 'Level 1: identity verified', body: 'Your BVN matches the name on your payout bank account.' },
  { tier: 2, icon: Building2, title: 'Level 2: business verified', body: 'Your marketplace has checked your business registration (CAC).' },
];

async function Verification() {
  const [limits, balances] = await Promise.all([me.limits(), me.balances()]);
  // Naira first, then any currency the vendor holds.
  const held = new Set(['NGN', ...balances.balances.map((b) => b.currency)]);
  const rows = limits.currencies.filter((c) => held.has(c.currency));

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
      <Card className="p-5">
        <SectionHeader title="Your level" />
        <ol className="space-y-3">
          {LEVELS.map((l) => {
            const current = l.tier === limits.kycTier;
            const done = l.tier < limits.kycTier;
            return (
              <li
                key={l.tier}
                className={clsx('flex items-start gap-3 rounded-2xl p-3 ring-1', current ? 'bg-brand-50 ring-brand-200' : 'ring-line')}
                aria-current={current ? 'step' : undefined}
              >
                <l.icon className={clsx('mt-0.5 size-5 shrink-0', current || done ? 'text-brand-800' : 'text-subtle')} aria-hidden />
                <div>
                  <p className="text-sm font-bold">
                    {l.title} {current && <span className="ml-1 rounded-full bg-brand-800 px-2 py-0.5 text-[10px] text-white">You</span>}
                  </p>
                  <p className="text-xs text-muted">{l.body}</p>
                </div>
              </li>
            );
          })}
        </ol>

        {limits.kycTier === 0 && (
          <div className="mt-5">
            {limits.identityChecksAvailable ? (
              <BvnForm />
            ) : (
              <p className="text-xs text-muted">Identity checks aren’t available here yet. Ask your marketplace to verify you.</p>
            )}
          </div>
        )}
        {limits.kycTier === 1 && (
          <p className="mt-5 text-xs text-muted">To reach level 2, send your CAC registration to your marketplace. Two of their staff check it.</p>
        )}
      </Card>

      <Card className="p-5">
        <SectionHeader title="Your withdrawal limits" />
        {limits.kycTier === 0 ? (
          <p className="text-sm text-muted">None yet: verify your identity to start withdrawing.</p>
        ) : (
          <div className="space-y-4">
            {rows.map((c) => (
              <LimitTable key={c.currency} limit={c} />
            ))}
            <p className="text-xs text-subtle">
              “24 hours” and “30 days” count back from now. Withdrawals your bank returned don’t count.
            </p>
          </div>
        )}
      </Card>
    </div>
  );
}

function LimitTable({ limit: c }: { limit: CurrencyLimit }) {
  const money = (v: string | null) => (v === null ? 'None' : formatMoney(v, c.currency));
  const rows = [
    ['One withdrawal', money(c.perWithdrawal), null],
    ['Any 24 hours', money(c.daily), `${money(c.usedToday)} used`],
    ['Any 30 days', money(c.monthly), `${money(c.usedThisMonth)} used`],
  ];
  return (
    <table className="w-full text-sm">
      <caption className="mb-1 text-left text-xs font-bold text-muted">
        {c.currency} · up to {money(c.availableNow)} now
      </caption>
      <tbody className="divide-y divide-line/70">
        {rows.map(([label, max, used]) => (
          <tr key={label}>
            <th scope="row" className="py-2 text-left font-semibold">
              {label}
            </th>
            <td className="tabular py-2 text-right font-bold">{max}</td>
            <td className="tabular py-2 pl-3 text-right text-xs text-subtle">{used}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
