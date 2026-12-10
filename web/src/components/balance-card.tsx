'use client';

import { ArrowUpRight, Eye, EyeOff } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import type { Balance } from '@/lib/api';
import { formatMoney } from '@/lib/money';
import { Logo } from './logo';

/**
 * The page's one hero figure: available balance. Pending (still in the refund
 * window) sits beneath it, so vendors never confuse "earned" with "withdrawable".
 */
export function BalanceCard({
  balance,
  currencies,
  earnedThisMonth,
}: {
  balance: Balance;
  currencies: string[];
  /** Net earnings so far this month (minor units). Deliberately not a % change:
   *  a partial month against a full one would always look like a collapse. */
  earnedThisMonth: string | null;
}) {
  const [hidden, setHidden] = useState(false);
  const mask = (s: string) => (hidden ? '••••••' : s);

  return (
    <section className="card-money relative overflow-hidden rounded-3xl p-5 text-white shadow-[var(--shadow-float)] sm:p-6">
      <div className="pointer-events-none absolute -top-10 -right-10 size-48 rounded-full bg-white/5" aria-hidden />
      <div className="pointer-events-none absolute -right-20 -bottom-24 size-64 rounded-full bg-white/5" aria-hidden />

      <div className="relative flex items-center justify-between">
        <p className="text-sm font-medium text-white/75">Available to withdraw</p>
        {currencies.length > 1 && (
          <nav className="flex gap-1 rounded-full bg-white/10 p-0.5" aria-label="Currency">
            {currencies.map((c) => (
              <Link
                key={c}
                href={`/?ccy=${c}`}
                scroll={false}
                aria-current={c === balance.currency ? 'true' : undefined}
                className={`touch-target rounded-full px-2.5 py-0.5 text-[11px] font-bold ${c === balance.currency ? 'bg-white text-brand-900' : 'text-white/80'}`}
              >
                {c}
              </Link>
            ))}
          </nav>
        )}
      </div>

      <div className="relative mt-2 flex items-center gap-3">
        <p className="text-[40px] leading-none font-extrabold tracking-tight sm:text-5xl">{mask(formatMoney(balance.available, balance.currency))}</p>
        <button
          onClick={() => setHidden((h) => !h)}
          className="touch-target grid size-8 place-items-center rounded-full text-white/70 hover:bg-white/10 hover:text-white"
          aria-label={hidden ? 'Show balance' : 'Hide balance'}
        >
          {hidden ? <Eye className="size-4" aria-hidden /> : <EyeOff className="size-4" aria-hidden />}
        </button>
      </div>

      {earnedThisMonth && (
        <p className="relative mt-2 inline-flex items-center gap-1 rounded-full bg-white/10 px-2 py-0.5 text-xs font-semibold">
          <ArrowUpRight className="size-3.5" aria-hidden />
          {mask(formatMoney(earnedThisMonth, balance.currency))} earned this month
        </p>
      )}

      <div className="relative mt-6 flex items-end justify-between gap-4">
        <div>
          <p className="text-xs text-white/65">Pending · in refund window</p>
          <p className="tabular mt-0.5 text-lg font-bold">{mask(formatMoney(balance.pending, balance.currency))}</p>
        </div>
        <Logo light className="opacity-90 [&_span:last-child]:hidden" />
      </div>
    </section>
  );
}
