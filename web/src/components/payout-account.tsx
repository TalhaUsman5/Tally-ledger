import clsx from 'clsx';
import { Landmark, ShieldAlert } from 'lucide-react';
import Link from 'next/link';
import type { PayoutAccount } from '@/lib/api';
import { IconBadge } from './ui';

const when = (iso: string) =>
  new Date(iso).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lagos' });

/** One line for where the money goes, e.g. "Zenith Bank ••••7891". */
export function payoutAccountLabel(a: PayoutAccount | null): string {
  if (!a) return 'Not set';
  return a.source === 'verified' ? `${a.bankName} ${a.accountNumber}` : 'Set by the marketplace';
}

/** Where withdrawals go, and whether a recent change is still on hold. */
export function PayoutAccountCard({ account, manage = true }: { account: PayoutAccount | null; manage?: boolean }) {
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-3 rounded-2xl bg-canvas p-3">
        <IconBadge icon={Landmark} />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold">{account ? payoutAccountLabel(account) : 'No payout account yet'}</p>
          <p className="truncate text-xs text-subtle">
            {!account
              ? 'Add the bank account your withdrawals should go to.'
              : account.source === 'verified'
                ? `${account.accountName} · checked with the bank`
                : `Paystack recipient ${account.recipientCode}`}
          </p>
        </div>
        {manage && (
          <Link
            href="/payout-account"
            className={clsx(
              'touch-target shrink-0 rounded-full px-3 py-1.5 text-xs font-bold ring-1',
              account ? 'bg-white text-brand-800 ring-brand-200 hover:bg-brand-50' : 'bg-brand-800 text-white ring-brand-800 hover:bg-brand-900',
            )}
          >
            {account ? 'Change' : 'Add'}
          </Link>
        )}
      </div>
      {account?.onHold && (
        <p className="flex items-start gap-2 rounded-2xl bg-[#fff4e0] px-3 py-2.5 text-xs text-warning-ink">
          <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>
            This account was added recently. For your safety, withdrawals to it start <strong>{when(account.usableFrom)}</strong>. If you didn’t make
            this change, contact your marketplace now.
          </span>
        </p>
      )}
    </div>
  );
}
