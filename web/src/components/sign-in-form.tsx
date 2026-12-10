'use client';

import { ArrowRight, LoaderCircle, LockKeyhole, Mail, TriangleAlert } from 'lucide-react';
import clsx from 'clsx';
import { useActionState, useEffect, useState } from 'react';
import { signIn, type ActionState } from '@/app/actions';

export function SignInForm({
  demoAccounts,
  google,
  sandboxHint,
}: {
  demoAccounts: { email: string; name: string }[];
  google: boolean;
  sandboxHint: boolean;
}) {
  const [state, action, pending] = useActionState<ActionState, FormData>(signIn, { status: 'idle' });
  const [leaving, setLeaving] = useState(false);
  // Back from Google restores this page from the back/forward cache: re-enable the button.
  useEffect(() => {
    const reset = (e: PageTransitionEvent) => e.persisted && setLeaving(false);
    window.addEventListener('pageshow', reset);
    return () => window.removeEventListener('pageshow', reset);
  }, []);
  return (
    <form action={action} className="mt-6 space-y-3">
      {google && (
        <>
          {/* A plain link: the sign-in is a full-page redirect to Google and back. */}
          <a
            href="/auth/google"
            onClick={() => setLeaving(true)}
            aria-disabled={leaving}
            className={clsx(
              'flex h-12 w-full items-center justify-center gap-3 rounded-full bg-white text-sm font-bold text-ink ring-1 ring-line transition hover:bg-canvas',
              leaving && 'pointer-events-none opacity-60',
            )}
          >
            {leaving ? <LoaderCircle className="size-4 animate-spin" aria-hidden /> : <GoogleMark />}
            Continue with Google
          </a>
          {sandboxHint && <p className="text-center text-xs text-subtle">New to Tally? Google opens a private sandbox store with sample sales.</p>}
          <div className="flex items-center gap-3 py-1 text-xs font-semibold text-subtle" aria-hidden>
            <span className="h-px flex-1 bg-line" />
            or with email
            <span className="h-px flex-1 bg-line" />
          </div>
        </>
      )}
      <label className="flex items-center gap-3 rounded-2xl bg-white px-4 ring-1 ring-line focus-within:ring-2 focus-within:ring-brand-500">
        <Mail className="size-4 text-subtle" aria-hidden />
        <span className="sr-only">Email</span>
        <input
          name="email"
          type="email"
          autoComplete="username"
          placeholder="Email"
          className="h-12 flex-1 bg-transparent text-base outline-none placeholder:text-subtle"
        />
      </label>
      <label className="flex items-center gap-3 rounded-2xl bg-white px-4 ring-1 ring-line focus-within:ring-2 focus-within:ring-brand-500">
        <LockKeyhole className="size-4 text-subtle" aria-hidden />
        <span className="sr-only">Password</span>
        <input
          name="password"
          type="password"
          autoComplete="current-password"
          placeholder="Password"
          className="h-12 flex-1 bg-transparent text-base outline-none placeholder:text-subtle"
        />
      </label>
      {state.status === 'error' && (
        <p role="alert" className="flex items-start gap-2 rounded-2xl bg-[#fde7e7] px-3 py-2.5 text-sm text-critical-ink">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          {state.message}
        </p>
      )}
      <button
        type="submit"
        disabled={pending}
        className="flex h-12 w-full items-center justify-center gap-2 rounded-full bg-brand-800 text-sm font-bold text-white transition hover:bg-brand-900 disabled:opacity-60"
      >
        {pending && <LoaderCircle className="size-4 animate-spin" aria-hidden />}
        Sign in
      </button>

      {demoAccounts.length > 0 && (
        <fieldset className="mt-6 rounded-2xl border border-dashed border-brand-300 p-3" disabled={pending}>
          <legend className="px-1 text-xs font-semibold tracking-wide text-brand-800 uppercase">Demo stores</legend>
          <ul className="space-y-1">
            {demoAccounts.map((a) => (
              <li key={a.email}>
                <button
                  type="submit"
                  formNoValidate // a half-typed email above must not block a demo sign-in
                  name="demo"
                  value={a.email}
                  className="group flex min-h-11 w-full items-center gap-3 rounded-xl px-2 text-left hover:bg-brand-50"
                >
                  <span className="grid size-9 place-items-center rounded-full bg-gradient-to-br from-brand-500 to-brand-800 text-xs font-bold text-white">
                    {a.name
                      .split(/\s+/)
                      .slice(0, 2)
                      .map((w) => w[0])
                      .join('')}
                  </span>
                  <span className="flex-1">
                    <span className="block text-sm font-semibold">{a.name}</span>
                    <span className="block text-xs text-subtle">{a.email}</span>
                  </span>
                  <ArrowRight className="size-4 text-subtle transition group-hover:translate-x-0.5 group-hover:text-brand-700" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        </fieldset>
      )}
    </form>
  );
}

/** Google's "G" mark, as its sign-in branding guidelines require on the button. */
function GoogleMark() {
  return (
    <svg viewBox="0 0 48 48" className="size-[18px]" aria-hidden>
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}
