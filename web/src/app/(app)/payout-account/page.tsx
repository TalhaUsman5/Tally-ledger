import { ArrowLeft } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';
import { PayoutAccountForm } from '@/components/forms';
import { PayoutAccountCard } from '@/components/payout-account';
import { Card, PageTitle, SectionHeader, Skeleton } from '@/components/ui';
import { me } from '@/lib/api';

export const metadata: Metadata = { title: 'Payout account' };

export default function PayoutAccountPage() {
  return (
    <>
      <Link href="/withdraw" className="touch-target mb-3 inline-flex items-center gap-1 text-sm font-semibold text-muted hover:text-ink">
        <ArrowLeft className="size-4" aria-hidden /> Withdraw
      </Link>
      <PageTitle title="Payout account" subtitle="The bank account your withdrawals go to." />
      <Suspense fallback={<Skeleton className="h-96 rounded-3xl" />}>
        <PayoutAccount />
      </Suspense>
    </>
  );
}

async function PayoutAccount() {
  const [{ payoutAccount }, { data: banks }, vendor] = await Promise.all([me.payoutAccount(), me.banks(), me.profile()]);
  const holdHours = Math.round(vendor.bankChangeHoldSeconds / 3600);
  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
      <Card className="p-5">
        <SectionHeader title="Current account" />
        <PayoutAccountCard account={payoutAccount} manage={false} />
        <div className="mt-5 space-y-2 text-xs text-muted">
          <p>
            <strong className="text-ink">Checked with your bank.</strong> We ask the bank who holds the account and show you the name before
            anything is saved, so a mistyped number can’t send your money to a stranger.
          </p>
          {holdHours > 0 && (
            <p>
              <strong className="text-ink">A {holdHours}-hour hold after a change.</strong> If someone got into your account and changed where your
              money goes, you’d be told straight away and have time to stop it before any withdrawal is sent.
            </p>
          )}
        </div>
      </Card>
      <Card className="p-5">
        <SectionHeader title={payoutAccount ? 'Change account' : 'Add an account'} />
        <PayoutAccountForm banks={banks} replacing={payoutAccount !== null} holdHours={holdHours} />
      </Card>
    </div>
  );
}
