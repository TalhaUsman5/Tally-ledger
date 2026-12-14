import { ArrowLeft } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';
import { SecurityPanel } from '@/components/security';
import { Card, PageTitle, SectionHeader, Skeleton } from '@/components/ui';
import { me } from '@/lib/api';

export const metadata: Metadata = { title: 'Sign-in security' };

export default function SecurityPage() {
  return (
    <>
      <Link href="/profile" className="touch-target mb-3 inline-flex items-center gap-1 text-sm font-semibold text-muted hover:text-ink">
        <ArrowLeft className="size-4" aria-hidden /> Profile
      </Link>
      <PageTitle title="Sign-in security" subtitle="A second check before anyone changes where your money goes." />
      <Suspense fallback={<Skeleton className="h-96 rounded-3xl" />}>
        <Security />
      </Suspense>
    </>
  );
}

async function Security() {
  const state = await me.security();
  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
      <Card className="p-5">
        <SectionHeader title="Authenticator app" />
        <SecurityPanel state={state} />
      </Card>
      <Card className="p-5">
        <SectionHeader title="Why this matters" />
        <div className="space-y-2 text-xs text-muted">
          <p>
            <strong className="text-ink">Your password isn’t enough on its own.</strong> Changing your payout bank account needs a 6-digit code
            from an app on your phone (Google Authenticator, Microsoft Authenticator, 1Password and others). Someone with your password, or with
            this browser, still can’t redirect your money.
          </p>
          <p>
            <strong className="text-ink">Each code works once</strong> and only for the change you’re making, for 5 minutes.
          </p>
          <p>
            <strong className="text-ink">Recovery codes</strong> stand in for your phone if you lose it. Keep them somewhere safe, away from this
            device. Each one works once.
          </p>
          <p>
            <strong className="text-ink">You’ll be told</strong> whenever an authenticator app is added or removed, or a recovery code is used.
          </p>
        </div>
      </Card>
    </div>
  );
}
