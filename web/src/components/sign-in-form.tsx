'use client';

import { ArrowRight, LoaderCircle, LockKeyhole, Mail, TriangleAlert } from 'lucide-react';
import { useActionState } from 'react';
import { signIn, type ActionState } from '@/app/actions';

export function SignInForm({ demoAccounts }: { demoAccounts: { email: string; name: string }[] }) {
  const [state, action, pending] = useActionState<ActionState, FormData>(signIn, { status: 'idle' });
  return (
    <form action={action} className="mt-6 space-y-3">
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
