import type { Metadata } from 'next';
import { Suspense } from 'react';
import { ConvertForm } from '@/components/forms';
import { Card, PageTitle, SectionHeader, Skeleton } from '@/components/ui';
import { me } from '@/lib/api';
import { CURRENCY_NAMES, formatMoney } from '@/lib/money';

export const metadata: Metadata = { title: 'Wallets' };

const FLAG_TONE: Record<string, string> = {
  NGN: 'from-[#0f7a4c] to-[#23a86c]',
  USD: 'from-[#1b64be] to-[#519ced]',
  GHS: 'from-[#b4501a] to-[#f47230]',
  KES: 'from-[#6a4ce2] to-[#9887ef]',
  ZAR: 'from-[#0e5436] to-[#f2a600]',
};

export default function WalletsPage() {
  return (
    <>
      <PageTitle title="Wallets" subtitle="One wallet per currency. Convert between them at a locked rate." />
      <Suspense
        fallback={
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1.2fr_1fr]">
            <Skeleton className="h-72 rounded-3xl" />
            <Skeleton className="h-96 rounded-3xl" />
          </div>
        }
      >
        <Wallets />
      </Suspense>
    </>
  );
}

async function Wallets() {
  const { balances } = await me.balances();
  const wallets = balances.length ? balances : [{ currency: 'NGN', available: '0', pending: '0' }];

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1.2fr_1fr]">
      <Card className="p-5">
        <SectionHeader title="Your wallets" />
        <ul className="divide-y divide-line/70">
          {wallets.map((w) => (
            <li key={w.currency} className="flex items-center gap-3 py-4">
              <span className={`grid size-11 place-items-center rounded-2xl bg-gradient-to-br text-xs font-extrabold text-white ${FLAG_TONE[w.currency] ?? FLAG_TONE.NGN}`}>
                {w.currency}
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold">{CURRENCY_NAMES[w.currency] ?? w.currency}</p>
                <p className="text-xs text-subtle">{formatMoney(w.pending, w.currency)} pending</p>
              </div>
              <div className="text-right">
                <p className="tabular text-base font-bold">{formatMoney(w.available, w.currency)}</p>
                <p className="text-[11px] text-subtle">available</p>
              </div>
            </li>
          ))}
        </ul>
        <p className="mt-4 rounded-2xl bg-canvas p-3 text-xs text-muted">
          Each wallet is its own ledger account. A conversion posts in both currencies at once, and each side balances on its own, so
          no money appears or disappears in the exchange.
        </p>
      </Card>

      <Card className="p-5" id="convert">
        <SectionHeader title="Convert" />
        <ConvertForm balances={wallets} />
      </Card>
    </div>
  );
}
