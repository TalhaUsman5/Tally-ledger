import { BadgeCheck, Bell, ChevronRight, CircleHelp, FileText, KeyRound, Landmark, LogOut, Percent, ShieldAlert, ShieldCheck, Timer } from 'lucide-react';
import type { Metadata } from 'next';
import { Suspense } from 'react';
import { signOut } from '@/app/actions';
import Link from 'next/link';
import { Ring } from '@/components/charts';
import { payoutAccountLabel } from '@/components/payout-account';
import { DevTools } from '@/components/forms';
import { Avatar, Card, Skeleton } from '@/components/ui';
import { me, platform } from '@/lib/api';
import { longDate } from '@/lib/dates';
import { devToolsEnabled } from '@/lib/session';

export const metadata: Metadata = { title: 'Profile' };

export default function ProfilePage() {
  return (
    <Suspense fallback={<Skeleton className="h-[560px] rounded-3xl" />}>
      <Profile />
    </Suspense>
  );
}

async function Profile() {
  const [vendor, recon, security, disputes] = await Promise.all([me.profile(), platform.recon(), me.security(), me.disputes()]);
  const openDisputes = disputes.data.filter((d) => d.status === 'open').length;
  const passed = recon.checks.filter((c) => c.ok).length;
  const days = Math.round(vendor.payoutHoldSeconds / 86_400);

  const rows = [
    { icon: Landmark, label: 'Payout account', value: payoutAccountLabel(vendor.payoutAccount), href: '/payout-account' },
    { icon: BadgeCheck, label: 'Verification', value: `Level ${vendor.kycTier}`, href: '/verification' },
    { icon: FileText, label: 'Statements', value: 'Monthly and CSV', href: '/statements' },
    { icon: ShieldAlert, label: 'Disputes', value: openDisputes ? `${openDisputes} open` : 'None open', href: '/disputes' },
    { icon: KeyRound, label: 'Sign-in security', value: security.authenticator ? 'Authenticator app on' : 'Not set up', href: '/security' },
    {
      icon: Percent,
      label: 'Marketplace commission',
      value: vendor.vatBps > 0 ? `${vendor.commissionBps / 100}% + ${vendor.vatBps / 100}% VAT on it` : `${vendor.commissionBps / 100}%`,
    },
    { icon: Timer, label: 'Refund window', value: `${days} days` },
    { icon: Bell, label: 'Notifications', value: 'Email' },
    { icon: CircleHelp, label: 'Help & support', value: '' },
  ];

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1fr_1.1fr]">
      <div className="space-y-5">
        <div className="flex items-center gap-4">
          <Avatar name={vendor.name} size="lg" />
          <div>
            <h1 className="text-xl font-extrabold tracking-tight">{vendor.name}</h1>
            <p className="text-sm text-muted">Selling since {longDate(vendor.createdAt)}</p>
          </div>
        </div>

        <section className="card-money flex items-center gap-4 rounded-3xl p-5 text-white shadow-[var(--shadow-float)]">
          <div className="flex-1">
            <p className="text-xs text-white/70">Your books</p>
            <p className="mt-1 flex items-center gap-1.5 text-xl font-extrabold">
              <ShieldCheck className="size-5" aria-hidden />
              {recon.ok ? 'Balanced to the kobo' : 'Under review'}
            </p>
            <p className="mt-1 text-xs text-white/75">
              {passed} of {recon.checks.length} reconciliation checks passed just now.
            </p>
          </div>
          <Ring value={passed / recon.checks.length} label="Reconciliation checks passed">
            {passed}/{recon.checks.length}
          </Ring>
        </section>

        <details className="rounded-3xl bg-white p-5 text-sm shadow-[var(--shadow-card)]">
          <summary className="touch-target cursor-pointer font-bold select-none">What gets checked</summary>
          <ul className="mt-3 space-y-2">
            {recon.checks.map((c) => (
              <li key={c.name} className="flex items-start gap-2 text-xs text-muted">
                <span className={c.ok ? 'text-good-ink' : 'text-critical-ink'} aria-label={c.ok ? 'Passed' : 'Failed'}>
                  {c.ok ? '✓' : '✗'}
                </span>
                {c.description}
              </li>
            ))}
          </ul>
        </details>
      </div>

      <div className="space-y-5">
        <Card className="p-2">
          <ul className="divide-y divide-line/70">
            {rows.map(({ icon: Icon, label, value, href }) => {
              const inner = (
                <>
                  <Icon className="size-5 text-muted" aria-hidden />
                  <span className="flex-1 text-sm font-semibold">{label}</span>
                  <span className="text-xs text-subtle">{value}</span>
                  <ChevronRight className="size-4 text-subtle" aria-hidden />
                </>
              );
              return (
                <li key={label}>
                  {href ? (
                    <Link href={href} className="flex items-center gap-3 rounded-2xl px-3 py-3.5 hover:bg-canvas">
                      {inner}
                    </Link>
                  ) : (
                    <div className="flex items-center gap-3 px-3 py-3.5">{inner}</div>
                  )}
                </li>
              );
            })}
          </ul>
        </Card>

        {devToolsEnabled() && <DevTools />}

        <form action={signOut}>
          <button className="flex w-full items-center justify-center gap-2 rounded-full bg-brand-50 py-3.5 text-sm font-bold text-brand-800 ring-1 ring-brand-200 hover:bg-brand-100">
            <LogOut className="size-4" aria-hidden /> Sign out
          </button>
        </form>
      </div>
    </div>
  );
}
