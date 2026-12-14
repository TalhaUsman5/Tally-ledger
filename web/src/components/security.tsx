'use client';

import { Copy, KeyRound, ShieldCheck, Smartphone } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useActionState, useState, useTransition } from 'react';
import {
  type ActionState,
  type AuthenticatorSetupState,
  confirmAuthenticator,
  removeAuthenticator,
  replaceRecoveryCodes,
  startAuthenticatorSetup,
} from '@/app/actions';
import type { SecurityState } from '@/lib/api';
import { longDate } from '@/lib/dates';
import { CodeInput, Feedback, Submit } from './forms';

/** Set up, or manage, the authenticator app that bank changes ask a code from. */
export function SecurityPanel({ state }: { state: SecurityState }) {
  const router = useRouter();
  const [codes, setCodes] = useState<string[] | null>(null);
  if (codes) {
    return (
      <RecoveryCodeList
        codes={codes}
        onDone={() => {
          setCodes(null);
          router.refresh();
        }}
      />
    );
  }
  return state.authenticator ? <Manage state={state} onCodes={setCodes} /> : <SetUp onCodes={setCodes} />;
}

function SetUp({ onCodes }: { onCodes: (codes: string[]) => void }) {
  const [setup, setSetup] = useState<ActionState<AuthenticatorSetupState>>({ status: 'idle' });
  const [starting, start] = useTransition();
  const [confirm, confirmAction, confirming] = useActionState(async (prev: ActionState<string[]>, form: FormData) => {
    const next = await confirmAuthenticator(prev, form);
    if (next.status === 'ok' && next.data) onCodes(next.data);
    return next;
  }, { status: 'idle' });
  const ready = setup.status === 'ok' ? setup.data : undefined;

  if (!ready) {
    return (
      <div className="space-y-4">
        <div className="flex items-start gap-3 rounded-2xl bg-canvas p-4 ring-1 ring-line">
          <Smartphone className="mt-0.5 size-5 shrink-0 text-muted" aria-hidden />
          <p className="text-sm text-muted">Not set up yet. You’ll need it to change your payout bank account.</p>
        </div>
        <Feedback state={setup} />
        <button
          type="button"
          disabled={starting}
          onClick={() => start(async () => setSetup(await startAuthenticatorSetup()))}
          className="flex w-full items-center justify-center gap-2 rounded-full bg-brand-800 px-5 py-3.5 text-sm font-bold text-white shadow-sm transition hover:bg-brand-900 disabled:opacity-50"
        >
          <KeyRound className="size-4" aria-hidden /> Set up an authenticator app
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <ol className="list-decimal space-y-1 pl-5 text-sm text-muted">
        <li>Open your authenticator app and add an account.</li>
        <li>Scan this code, or type the key below.</li>
        <li>Enter the 6-digit code the app shows.</li>
      </ol>
      <div className="flex flex-col items-center gap-3 rounded-2xl bg-white p-4 ring-1 ring-line">
        {/* Our own SVG, generated on the server from the setup URI. */}
        <div className="size-48" aria-label="QR code for your authenticator app" role="img" dangerouslySetInnerHTML={{ __html: ready.qrSvg }} />
        <KeyText secret={ready.secret} />
        <a href={ready.otpauthUri} className="text-xs font-semibold text-brand-800 underline sm:hidden">
          On this phone? Open in your authenticator app
        </a>
      </div>
      <form action={confirmAction} className="space-y-3">
        <CodeInput />
        <Feedback state={confirm} />
        <Submit pending={confirming}>Turn it on</Submit>
      </form>
    </div>
  );
}

function KeyText({ secret }: { secret: string }) {
  const grouped = secret.match(/.{1,4}/g)?.join(' ') ?? secret;
  return (
    <div className="flex items-center gap-2">
      <code className="tabular rounded-lg bg-canvas px-2 py-1 text-xs font-bold tracking-wider break-all">{grouped}</code>
      <button
        type="button"
        onClick={() => navigator.clipboard?.writeText(secret)}
        className="touch-target rounded-full p-1 text-muted hover:text-ink"
        aria-label="Copy key"
      >
        <Copy className="size-4" aria-hidden />
      </button>
    </div>
  );
}

function Manage({ state, onCodes }: { state: SecurityState; onCodes: (codes: string[]) => void }) {
  const [replace, replaceAction, replacing] = useActionState(async (prev: ActionState<string[]>, form: FormData) => {
    const next = await replaceRecoveryCodes(prev, form);
    if (next.status === 'ok' && next.data) onCodes(next.data);
    return next;
  }, { status: 'idle' });
  const [remove, removeAction, removing] = useActionState(removeAuthenticator, { status: 'idle' });
  const [open, setOpen] = useState<'codes' | 'remove' | null>(null);

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3 rounded-2xl bg-[#e4f6e7] p-4">
        <ShieldCheck className="mt-0.5 size-5 shrink-0 text-good-ink" aria-hidden />
        <div className="text-sm">
          <p className="font-bold text-good-ink">On since {longDate(state.authenticator!.enrolledAt)}</p>
          <p className="text-xs text-muted">
            {state.recoveryCodesLeft} recovery code{state.recoveryCodesLeft === 1 ? '' : 's'} left
            {state.recoveryCodesLeft <= 3 ? '. Make new ones soon.' : '.'}
          </p>
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        <Toggle active={open === 'codes'} onClick={() => setOpen(open === 'codes' ? null : 'codes')}>
          New recovery codes
        </Toggle>
        <Toggle active={open === 'remove'} onClick={() => setOpen(open === 'remove' ? null : 'remove')}>
          Remove app
        </Toggle>
      </div>

      {open === 'codes' && (
        <form action={replaceAction} className="space-y-3">
          <p className="text-xs text-muted">Your current recovery codes stop working.</p>
          <CodeInput allowRecovery />
          <Feedback state={replace} />
          <Submit pending={replacing}>Make new codes</Submit>
        </form>
      )}
      {open === 'remove' && (
        <form action={removeAction} className="space-y-3">
          <p className="text-xs text-warning-ink">You won’t be able to change your payout account until you set one up again.</p>
          <CodeInput allowRecovery />
          <Feedback state={remove} />
          <Submit pending={removing}>Remove authenticator app</Submit>
        </form>
      )}
    </div>
  );
}

function Toggle({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-full px-4 py-2 text-xs font-bold ring-1 transition ${active ? 'bg-ink text-white ring-ink' : 'bg-white text-ink ring-line hover:bg-canvas'}`}
    >
      {children}
    </button>
  );
}

function RecoveryCodeList({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const text = codes.join('\n');
  return (
    <div className="space-y-4">
      <div className="rounded-2xl bg-brand-50 p-4 ring-1 ring-brand-200">
        <p className="text-sm font-bold">Save your recovery codes</p>
        <p className="mt-1 text-xs text-muted">
          If you lose your phone, each of these works once instead of a code from the app. They won’t be shown again.
        </p>
        <ul className="tabular mt-3 grid grid-cols-2 gap-2 text-sm font-bold tracking-wider">
          {codes.map((c) => (
            <li key={c} className="rounded-lg bg-white px-2 py-1.5 text-center ring-1 ring-line">
              {c}
            </li>
          ))}
        </ul>
      </div>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => navigator.clipboard?.writeText(text)}
          className="flex-1 rounded-full bg-white px-4 py-3 text-sm font-bold ring-1 ring-line hover:bg-canvas"
        >
          Copy
        </button>
        <a
          href={`data:text/plain;charset=utf-8,${encodeURIComponent(`Tally recovery codes\n\n${text}\n`)}`}
          download="tally-recovery-codes.txt"
          className="flex-1 rounded-full bg-white px-4 py-3 text-center text-sm font-bold ring-1 ring-line hover:bg-canvas"
        >
          Download
        </a>
      </div>
      <button
        type="button"
        onClick={onDone}
        className="w-full rounded-full bg-brand-800 px-5 py-3.5 text-sm font-bold text-white shadow-sm hover:bg-brand-900"
      >
        I’ve saved them
      </button>
    </div>
  );
}
