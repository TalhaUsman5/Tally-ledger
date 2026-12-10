'use client';

import { RefreshCw, ServerCrash } from 'lucide-react';

export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  // In production Next.js hides server error messages, so this only matches in dev.
  const unreachable = /reach the ledger API/.test(error.message);
  const production = process.env.NODE_ENV === 'production';
  return (
    <div className="mx-auto mt-16 max-w-sm rounded-3xl bg-white p-8 text-center shadow-[var(--shadow-card)]">
      <span className="mx-auto mb-4 grid size-12 place-items-center rounded-2xl bg-[#fde7e7] text-critical-ink">
        <ServerCrash className="size-6" aria-hidden />
      </span>
      <h1 className="text-lg font-bold">{unreachable ? 'The ledger API is offline' : 'Something went wrong'}</h1>
      <p className="mt-2 text-sm text-muted">
        {unreachable
          ? 'Start it with "npm run dev" in the project root, then try again.'
          : production
            ? 'Your balances are safe. If the demo has been idle, its free server takes about a minute to wake: try again shortly.'
            : 'Your balances are safe. Please try again.'}
      </p>
      <button
        onClick={reset}
        className="mt-6 inline-flex items-center gap-2 rounded-full bg-brand-800 px-5 py-2.5 text-sm font-semibold text-white hover:bg-brand-900"
      >
        <RefreshCw className="size-4" aria-hidden />
        Try again
      </button>
    </div>
  );
}
