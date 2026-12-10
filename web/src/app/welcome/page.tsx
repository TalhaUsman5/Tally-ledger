import { ShieldCheck } from 'lucide-react';
import type { Metadata } from 'next';
import { Suspense } from 'react';
import { Logo } from '@/components/logo';
import { SignInForm } from '@/components/sign-in-form';
import { DEMO_ACCOUNTS } from '@/lib/demo';
import { GOOGLE_ERRORS, googleClientId } from '@/lib/google';
import { devToolsEnabled } from '@/lib/session';

export const metadata: Metadata = { title: 'Welcome' };

type Params = Promise<{ ended?: string; google?: string }>;

export default function WelcomePage({ searchParams }: { searchParams: Params }) {
  return (
    <main className="grid min-h-dvh lg:grid-cols-2">
      <section className="relative flex flex-col overflow-hidden bg-gradient-to-b from-[#dff3ea] via-[#eaf6f1] to-[#f7ede4] px-6 pt-10 pb-8 sm:px-12 lg:justify-between lg:py-14">
        <Logo />
        <div className="mt-10 max-w-md lg:mt-0">
          <h1 className="text-4xl leading-tight font-extrabold tracking-tight text-ink sm:text-5xl">
            Every sale,
            <br />
            accounted for.
          </h1>
          <p className="mt-4 text-base text-muted">
            See what you’ve earned, when it lands, and where every naira went, from a ledger that balances to the kobo.
          </p>
        </div>
        <Illustration />
      </section>

      <section className="flex items-center justify-center px-6 py-10 sm:px-12">
        <div className="w-full max-w-sm">
          <h2 className="text-xl font-bold">Sign in</h2>
          <p className="mt-1 text-sm text-muted">Use the account your marketplace set up for your store.</p>
          <Suspense>
            <EndedNotice searchParams={searchParams} />
          </Suspense>
          <SignInForm demoAccounts={devToolsEnabled() ? DEMO_ACCOUNTS : []} google={Boolean(googleClientId())} sandboxHint={devToolsEnabled()} />
          <p className="mt-8 flex items-start gap-2 text-xs text-subtle">
            <ShieldCheck className="mt-0.5 size-4 shrink-0 text-brand-600" aria-hidden />
            Your session lives in secure cookies this page’s scripts can’t read. The ledger checks every request against your own account.
          </p>
        </div>
      </section>
    </main>
  );
}

async function EndedNotice({ searchParams }: { searchParams: Params }) {
  const { ended, google } = await searchParams;
  const message = google ? (GOOGLE_ERRORS[google] ?? GOOGLE_ERRORS.failed) : ended === '1' ? 'Your session ended. Please sign in again.' : null;
  if (!message) return null;
  return (
    <p role="status" className="mt-4 rounded-2xl bg-[#fff1e5] px-3 py-2.5 text-sm text-[#8a3b00]">
      {message}
    </p>
  );
}

/** Original artwork: a market stall whose receipts settle into a balanced ledger. */
function Illustration() {
  return (
    <svg viewBox="0 0 420 300" className="mt-10 hidden w-full max-w-lg self-center lg:mt-0 lg:block" role="img" aria-label="Illustration of a market stall with a balanced ledger">
      <defs>
        <linearGradient id="awning" x1="0" x2="1">
          <stop offset="0" stopColor="#0f7a4c" />
          <stop offset="1" stopColor="#23a86c" />
        </linearGradient>
        <linearGradient id="sun" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ffd9a8" />
          <stop offset="1" stopColor="#ffd9a8" stopOpacity="0" />
        </linearGradient>
      </defs>
      <circle cx="320" cy="70" r="46" fill="url(#sun)" />
      <path d="M0 250 Q 110 215 210 240 T 420 228 V300 H0Z" fill="#cfe9dc" />
      {/* stall */}
      <rect x="60" y="120" width="170" height="120" rx="10" fill="#ffffff" />
      <path d="M50 120 h190 l-12 -38 h-166z" fill="url(#awning)" />
      {[0, 1, 2, 3, 4].map((i) => (
        <path key={i} d={`M${52 + i * 38} 120 q19 18 38 0`} fill={i % 2 ? '#0e5436' : '#23a86c'} />
      ))}
      <rect x="78" y="150" width="40" height="34" rx="6" fill="#f7c9a1" />
      <rect x="126" y="140" width="40" height="44" rx="6" fill="#8fd4b0" />
      <rect x="174" y="158" width="38" height="26" rx="6" fill="#257de0" opacity="0.75" />
      <rect x="70" y="196" width="150" height="10" rx="5" fill="#e2f5ea" />
      {/* ledger card */}
      <g transform="translate(250 140)">
        <rect width="140" height="112" rx="16" fill="#0e5436" />
        <rect x="14" y="16" width="52" height="8" rx="4" fill="#8fd4b0" />
        <rect x="14" y="36" width="112" height="1.5" fill="#ffffff" opacity="0.2" />
        {[0, 1, 2].map((i) => (
          <g key={i} transform={`translate(0 ${48 + i * 18})`}>
            <rect x="14" width={40 + i * 8} height="6" rx="3" fill="#ffffff" opacity="0.55" />
            <rect x={98 - i * 6} width={28 + i * 6} height="6" rx="3" fill="#c3ead5" />
          </g>
        ))}
        <circle cx="118" cy="20" r="10" fill="#23a86c" />
        <path d="M113 20 l3.5 3.5 l6.5 -7" stroke="#ffffff" strokeWidth="2.4" fill="none" strokeLinecap="round" strokeLinejoin="round" />
      </g>
      {/* coins */}
      {[0, 1, 2].map((i) => (
        <ellipse key={i} cx="250" cy={236 - i * 7} rx="18" ry="6" fill={i === 2 ? '#ffd27a' : '#f2b84b'} />
      ))}
    </svg>
  );
}
