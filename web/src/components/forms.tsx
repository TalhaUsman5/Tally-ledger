'use client';

import clsx from 'clsx';
import { ArrowDownUp, CircleCheck, FastForward, KeyRound, LoaderCircle, ShieldAlert, Sparkles, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { useActionState, useEffect, useState } from 'react';
import {
  convert,
  fastForward,
  lookupBankAccount,
  requestQuote,
  savePayoutAccount,
  savePayoutSchedule,
  simulateChargeback,
  simulateSale,
  submitDisputeEvidence,
  turnOffPayoutSchedule,
  verifyBvn,
  withdraw,
  type ActionState,
} from '@/app/actions';
import type { Balance, Bank, Dispute, PayoutScheduleState } from '@/lib/api';
import { compareMinor, formatMoney, parseMajorInput, toDecimalString } from '@/lib/money';
import { useIdempotentAction } from './use-idempotent-action';

export function Feedback({ state }: { state: ActionState<unknown> }) {
  if (state.status === 'idle' || (state.status === 'ok' && !state.message)) return null;
  const ok = state.status === 'ok';
  const Icon = ok ? CircleCheck : TriangleAlert;
  return (
    <p
      role="status"
      className={clsx(
        'flex items-start gap-2 rounded-2xl px-3 py-2.5 text-sm',
        ok ? 'bg-[#e4f6e7] text-good-ink' : 'bg-[#fde7e7] text-critical-ink',
      )}
    >
      <Icon className="mt-0.5 size-4 shrink-0" aria-hidden />
      {state.message}
    </p>
  );
}

/** A one-time code from an authenticator app (or, where allowed, a recovery code). */
export function CodeInput({ label = 'Code from your authenticator app', allowRecovery = false }: { label?: string; allowRecovery?: boolean }) {
  return (
    <div>
      <label htmlFor="code" className="text-xs font-semibold text-muted">
        {label}
      </label>
      <input
        id="code"
        name="code"
        required
        inputMode={allowRecovery ? 'text' : 'numeric'}
        autoComplete="one-time-code"
        maxLength={allowRecovery ? 11 : 6}
        placeholder={allowRecovery ? '123456 or a recovery code' : '6 digits'}
        className="tabular mt-1.5 w-full rounded-2xl bg-canvas px-4 py-3.5 text-lg font-bold tracking-[0.3em] ring-1 ring-line outline-none placeholder:text-sm placeholder:font-semibold placeholder:tracking-normal placeholder:text-subtle/70 focus:ring-2 focus:ring-brand-600"
      />
      {allowRecovery && <p className="mt-1.5 text-xs text-subtle">Lost your phone? A recovery code works here instead, once.</p>}
    </div>
  );
}

export function Submit({ pending, children, disabled }: { pending: boolean; children: React.ReactNode; disabled?: boolean }) {
  return (
    <button
      type="submit"
      disabled={pending || disabled}
      className="flex w-full items-center justify-center gap-2 rounded-full bg-brand-800 px-5 py-3.5 text-sm font-bold text-white shadow-sm transition hover:bg-brand-900 disabled:cursor-not-allowed disabled:opacity-50"
    >
      {pending && <LoaderCircle className="size-4 animate-spin" aria-hidden />}
      {children}
    </button>
  );
}

// ---- Withdraw -------------------------------------------------------------------

export function WithdrawForm({ balances, allowance }: { balances: Balance[]; /** Per currency: the most one withdrawal can be now (limits). */ allowance: Record<string, string> }) {
  const [currency, setCurrency] = useState(balances[0]?.currency ?? 'NGN');
  const [amount, setAmount] = useState('');
  const [state, dispatch, pending] = useIdempotentAction(withdraw);
  const balance = balances.find((b) => b.currency === currency);
  const inWallet = balance?.available ?? '0';
  const allowed = allowance[currency] ?? '0';
  // What can actually go out now: the balance, capped by the verification limits.
  const available = compareMinor(allowed, inWallet) < 0 ? allowed : inWallet;
  const limited = compareMinor(allowed, inWallet) < 0;
  const minor = parseMajorInput(amount, currency);
  const tooMuch = minor !== null && compareMinor(minor, available) > 0;

  // Clear the amount once a withdrawal goes through (adjusting state during
  // render when the action result changes, rather than in an effect).
  const [seen, setSeen] = useState(state);
  if (state !== seen) {
    setSeen(state);
    if (state.status === 'ok') setAmount('');
  }

  const fill = (fraction: number) => {
    const part = (BigInt(available) * BigInt(Math.round(fraction * 100))) / 100n;
    setAmount(part > 0n ? toDecimalString(part.toString(), currency) : '');
  };

  return (
    <form action={dispatch} className="space-y-4">
      {balances.length > 1 && (
        <div className="flex gap-2" role="radiogroup" aria-label="Currency">
          {balances.map((b) => (
            <label
              key={b.currency}
              className={clsx(
                'touch-target cursor-pointer rounded-full px-3 py-1.5 text-xs font-bold ring-1 transition',
                // the radio itself is visually hidden, so show its keyboard focus on the pill
                'has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-brand-600',
                b.currency === currency ? 'bg-brand-800 text-white ring-brand-800' : 'bg-white text-muted ring-line hover:text-ink',
              )}
            >
              <input type="radio" name="currency" value={b.currency} checked={b.currency === currency} onChange={() => setCurrency(b.currency)} className="sr-only" />
              {b.currency}
            </label>
          ))}
        </div>
      )}
      {balances.length <= 1 && <input type="hidden" name="currency" value={currency} />}

      <div>
        <label htmlFor="amount" className="text-xs font-semibold text-muted">
          Amount
        </label>
        <div className={clsx('mt-1.5 flex items-center rounded-2xl bg-canvas px-4 ring-1 transition focus-within:ring-2', tooMuch ? 'ring-critical' : 'ring-line focus-within:ring-brand-600')}>
          <span className="text-lg font-bold text-subtle">{currency}</span>
          <input
            id="amount"
            name="amount"
            inputMode="decimal"
            autoComplete="off"
            placeholder="0.00"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className="tabular w-full bg-transparent px-3 py-3.5 text-2xl font-extrabold text-ink outline-none placeholder:text-subtle/60"
            aria-describedby="amount-help"
          />
        </div>
        <p id="amount-help" className={clsx('mt-1.5 text-xs', tooMuch ? 'text-critical-ink' : 'text-subtle')}>
          {tooMuch ? (limited ? 'Over your withdrawal limit. ' : 'More than your available balance. ') : ''}
          {limited ? (
            <>
              You can withdraw up to {formatMoney(available, currency)} now (your{' '}
              <Link href="/verification" className="font-semibold underline">
                limits
              </Link>
              ). Balance: {formatMoney(inWallet, currency)}
            </>
          ) : (
            <>Available: {formatMoney(available, currency)}</>
          )}
        </p>
      </div>

      <div className="flex gap-2">
        {[
          ['25%', 0.25],
          ['50%', 0.5],
          ['Max', 1],
        ].map(([label, f]) => (
          <button
            key={label}
            type="button"
            onClick={() => fill(f as number)}
            className="touch-target flex-1 rounded-full bg-brand-50 py-2 text-xs font-bold text-brand-800 ring-1 ring-brand-200 hover:bg-brand-100"
          >
            {label}
          </button>
        ))}
      </div>

      <Feedback state={state} />
      <Submit pending={pending} disabled={!minor || tooMuch}>
        Withdraw {minor && !tooMuch ? formatMoney(minor, currency) : ''}
      </Submit>
      <p className="text-center text-[11px] text-subtle">Sent to your bank account through Paystack. Usually arrives within minutes.</p>
    </form>
  );
}

// ---- Verification ---------------------------------------------------------------------

export function BvnForm() {
  const [state, action, pending] = useActionState(verifyBvn, { status: 'idle' });
  return (
    <form action={action} className="space-y-3">
      <div>
        <label htmlFor="bvn" className="text-xs font-semibold text-muted">
          Bank Verification Number (BVN)
        </label>
        <input
          id="bvn"
          name="bvn"
          required
          inputMode="numeric"
          autoComplete="off"
          maxLength={11}
          placeholder="11 digits"
          className="tabular mt-1.5 w-full rounded-2xl bg-canvas px-4 py-3.5 text-lg font-bold tracking-wider ring-1 ring-line outline-none placeholder:text-sm placeholder:font-semibold placeholder:tracking-normal placeholder:text-subtle/70 focus:ring-2 focus:ring-brand-600"
        />
        <p className="mt-1.5 text-xs text-subtle">Dial *565*0# on the phone number registered with your bank to see it. We keep only the last four digits.</p>
      </div>
      <Feedback state={state} />
      <Submit pending={pending}>Verify my identity</Submit>
    </form>
  );
}

// ---- Convert ----------------------------------------------------------------------

const ALL = ['NGN', 'USD', 'GHS', 'KES', 'ZAR'];

export function ConvertForm({ balances }: { balances: Balance[] }) {
  const [from, setFrom] = useState(balances[0]?.currency ?? 'NGN');
  const [to, setTo] = useState(from === 'USD' ? 'NGN' : 'USD');
  const [quoteState, quoteAction, quoting] = useActionState(requestQuote, { status: 'idle' });
  const [convertState, convertAction, converting] = useIdempotentAction(convert);
  const [now, setNow] = useState(() => Date.now());
  // Controlled, because React resets uncontrolled fields after a form action and
  // the amount must still match the quote shown beneath it.
  const [amount, setAmount] = useState('');
  const quote = quoteState.status === 'ok' ? quoteState.data : undefined;
  const done = convertState.status === 'ok' && convertState.data?.id === quote?.id;
  const secondsLeft = quote ? Math.max(0, Math.round((new Date(quote.expiresAt).getTime() - now) / 1000)) : 0;
  const available = balances.find((b) => b.currency === from)?.available ?? '0';
  const minor = parseMajorInput(amount, from);
  const tooMuch = minor !== null && compareMinor(minor, available) > 0;

  useEffect(() => {
    if (!quote || done) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [quote, done]);

  const select = 'w-full appearance-none rounded-xl bg-white px-3 py-2 text-base font-bold ring-1 ring-line outline-none focus:ring-2 focus:ring-brand-600';

  return (
    <div className="space-y-4">
      <form action={quoteAction} className="space-y-3">
        <div className="grid grid-cols-[1fr_auto_1fr] items-end gap-2">
          <label className="text-xs font-semibold text-muted">
            From
            <select name="from" value={from} onChange={(e) => setFrom(e.target.value)} className={`${select} mt-1`}>
              {ALL.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
          <button
            type="button"
            onClick={() => {
              setFrom(to);
              setTo(from);
            }}
            className="touch-target mb-1 grid size-8 place-items-center rounded-full bg-brand-50 text-brand-800 ring-1 ring-brand-200"
            aria-label="Swap currencies"
          >
            <ArrowDownUp className="size-4" aria-hidden />
          </button>
          <label className="text-xs font-semibold text-muted">
            To
            <select name="to" value={to} onChange={(e) => setTo(e.target.value)} className={`${select} mt-1`}>
              {ALL.filter((c) => c !== from).map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
        </div>
        <label className="block text-xs font-semibold text-muted">
          Amount in {from}
          <input
            name="amount"
            inputMode="decimal"
            placeholder="0.00"
            autoComplete="off"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            aria-invalid={tooMuch}
            aria-describedby="convert-help"
            className={clsx(
              'tabular mt-1 w-full rounded-xl bg-canvas px-3 py-3 text-lg font-extrabold text-ink ring-1 outline-none focus:ring-2',
              tooMuch ? 'ring-critical' : 'ring-line focus:ring-brand-600',
            )}
          />
        </label>
        <p id="convert-help" className={clsx('text-xs', tooMuch ? 'text-critical-ink' : 'text-subtle')}>
          {tooMuch ? 'More than your available balance. ' : ''}Available: {formatMoney(available, from)}
        </p>
        <button
          type="submit"
          disabled={quoting || !minor || tooMuch}
          className="flex w-full items-center justify-center gap-2 rounded-full bg-white px-5 py-3 text-sm font-bold text-brand-800 ring-1 ring-brand-300 hover:bg-brand-50 disabled:opacity-50"
        >
          {quoting && <LoaderCircle className="size-4 animate-spin" aria-hidden />}
          Get a rate
        </button>
      </form>

      {quoteState.status === 'error' && <Feedback state={quoteState} />}

      {quote && (
        <form action={convertAction} className="space-y-3 rounded-2xl bg-brand-50 p-4 ring-1 ring-brand-200">
          <input type="hidden" name="quoteId" value={quote.id} />
          <div className="flex items-baseline justify-between">
            <span className="text-xs font-semibold text-muted">You convert</span>
            <span className="tabular font-bold">{formatMoney(quote.fromAmount, quote.fromCurrency)}</span>
          </div>
          <div className="flex items-baseline justify-between">
            <span className="text-xs font-semibold text-muted">You get</span>
            <span className="tabular text-xl font-extrabold text-brand-900">{formatMoney(quote.toAmount, quote.toCurrency)}</span>
          </div>
          <p className="text-[11px] text-muted">
            1 {quote.fromCurrency} = {quote.rate} {quote.toCurrency} · includes a 1% spread
          </p>
          <Feedback state={convertState} />
          {!done && (
            <>
              <Submit pending={converting} disabled={secondsLeft === 0}>
                {secondsLeft === 0 ? 'Rate expired, get a new one' : `Convert · rate held for ${secondsLeft}s`}
              </Submit>
            </>
          )}
        </form>
      )}
    </div>
  );
}

// ---- Demo tools -------------------------------------------------------------------

export function DevTools() {
  const [saleState, saleAction, selling] = useActionState(simulateSale, { status: 'idle' });
  const [ffState, ffAction, forwarding] = useActionState(fastForward, { status: 'idle' });
  const [cbState, cbAction, disputing] = useActionState(simulateChargeback, { status: 'idle' });
  const [lastUsed, setLastUsed] = useState<'sale' | 'skip' | 'chargeback'>('sale');
  const last = lastUsed === 'sale' ? saleState : lastUsed === 'skip' ? ffState : cbState;
  return (
    <div className="rounded-3xl border border-dashed border-brand-300 bg-white/60 p-4">
      <p className="text-xs font-bold tracking-wide text-brand-800 uppercase">Demo controls</p>
      <p className="mt-1 text-xs text-muted">Plays the buyer and Paystack (fake mode) so you can watch money move.</p>
      <div className="mt-3 grid grid-cols-2 gap-2">
        <form action={saleAction} onSubmit={() => setLastUsed('sale')}>
          <button disabled={selling} className="touch-target flex w-full items-center justify-center gap-1.5 rounded-full bg-brand-800 px-3 py-2.5 text-xs font-bold text-white hover:bg-brand-900 disabled:opacity-60">
            {selling ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden /> : <Sparkles className="size-3.5" aria-hidden />}
            Simulate a sale
          </button>
        </form>
        <form action={ffAction} onSubmit={() => setLastUsed('skip')}>
          <button disabled={forwarding} className="touch-target flex w-full items-center justify-center gap-1.5 rounded-full bg-white px-3 py-2.5 text-xs font-bold text-brand-800 ring-1 ring-brand-300 hover:bg-brand-50 disabled:opacity-60">
            {forwarding ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden /> : <FastForward className="size-3.5" aria-hidden />}
            Skip 8 days
          </button>
        </form>
        <form action={cbAction} onSubmit={() => setLastUsed('chargeback')} className="col-span-2">
          <button disabled={disputing} className="touch-target flex w-full items-center justify-center gap-1.5 rounded-full bg-white px-3 py-2.5 text-xs font-bold text-critical-ink ring-1 ring-line hover:bg-[#fde7e7] disabled:opacity-60">
            {disputing ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden /> : <ShieldAlert className="size-3.5" aria-hidden />}
            Buyer’s bank disputes the latest sale
          </button>
        </form>
      </div>
      <div className="mt-3 empty:hidden">
        <Feedback state={last} />
      </div>
    </div>
  );
}

// ---- Disputes ---------------------------------------------------------------------

/**
 * What the bank needs to side with the vendor: who bought, what was delivered,
 * where and when. Pre-filled with what was sent before, so it can be corrected.
 */
export function DisputeEvidenceForm({ dispute, buyerEmail }: { dispute: Dispute; buyerEmail?: string }) {
  const [state, action, sending] = useActionState(submitDisputeEvidence, { status: 'idle' });
  const e = dispute.evidence;
  const field = 'mt-1.5 w-full rounded-2xl bg-canvas px-4 py-3 text-sm ring-1 ring-line outline-none focus:ring-2 focus:ring-brand-600';
  const label = 'text-xs font-semibold text-muted';
  const id = (k: string) => `${k}-${dispute.id}`;
  return (
    <form action={action} className="space-y-3">
      <input type="hidden" name="disputeId" value={dispute.id} />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor={id('customerName')} className={label}>Buyer’s name</label>
          <input id={id('customerName')} name="customerName" required minLength={2} defaultValue={e?.customerName ?? ''} autoComplete="off" className={field} />
        </div>
        <div>
          <label htmlFor={id('customerEmail')} className={label}>Buyer’s email</label>
          <input id={id('customerEmail')} name="customerEmail" type="email" required defaultValue={e?.customerEmail ?? buyerEmail ?? ''} autoComplete="off" className={field} />
        </div>
      </div>
      <div>
        <label htmlFor={id('serviceDetails')} className={label}>What was sold, and how it was delivered</label>
        <textarea
          id={id('serviceDetails')}
          name="serviceDetails"
          required
          minLength={20}
          maxLength={2000}
          rows={3}
          defaultValue={e?.serviceDetails ?? ''}
          placeholder="Two pairs of Ankara trousers, sent by GIG Logistics (waybill GIG-48213), signed for by the buyer."
          className={field}
        />
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_10rem]">
        <div>
          <label htmlFor={id('deliveryAddress')} className={label}>Delivery address <span className="font-normal">(optional)</span></label>
          <input id={id('deliveryAddress')} name="deliveryAddress" defaultValue={e?.deliveryAddress ?? ''} className={field} />
        </div>
        <div>
          <label htmlFor={id('deliveryDate')} className={label}>Delivered on <span className="font-normal">(optional)</span></label>
          <input id={id('deliveryDate')} name="deliveryDate" type="date" defaultValue={e?.deliveryDate ?? ''} className={field} />
        </div>
      </div>
      <div>
        <label htmlFor={id('customerPhone')} className={label}>Buyer’s phone <span className="font-normal">(optional)</span></label>
        <input id={id('customerPhone')} name="customerPhone" inputMode="tel" defaultValue={e?.customerPhone ?? ''} className={field} />
      </div>
      <Feedback state={state} />
      <button disabled={sending} className="touch-target w-full rounded-full bg-brand-800 py-3 text-sm font-bold text-white shadow-sm hover:bg-brand-900 disabled:opacity-60">
        {sending ? 'Sending…' : e ? 'Update what I sent' : 'Send to the marketplace'}
      </button>
    </form>
  );
}

// ---- Payout account -----------------------------------------------------------------

/**
 * Two steps, so a typo can't send money to a stranger: look the account up and
 * show the name the bank gives, then save it only once the person confirms
 * that name. Changing the number or bank goes back to step one.
 */
export function PayoutAccountForm({
  banks,
  replacing,
  holdLabel,
  hasAuthenticator,
}: {
  banks: Bank[];
  replacing: boolean;
  /** e.g. "24 hours"; null when the marketplace has no hold. */
  holdLabel: string | null;
  hasAuthenticator: boolean;
}) {
  const [bankCode, setBankCode] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [lookup, lookupAction, looking] = useActionState(lookupBankAccount, { status: 'idle' });
  const [save, saveAction, saving] = useActionState(savePayoutAccount, { status: 'idle' });
  const found = lookup.status === 'ok' ? lookup.data : undefined;
  // The confirmation only counts for exactly the account that was looked up.
  const current = found && found.bank.code === bankCode && found.accountNumber === accountNumber ? found : undefined;
  const saved = save.status === 'ok';

  if (!hasAuthenticator) {
    return (
      <div className="space-y-3 rounded-2xl bg-brand-50 p-4 ring-1 ring-brand-200">
        <KeyRound className="size-5 text-brand-800" aria-hidden />
        <p className="text-sm font-bold">Set up an authenticator app first</p>
        <p className="text-xs text-muted">
          Changing where your money goes needs a code from an app on your phone, so someone who gets hold of your password or this browser
          can’t do it.
        </p>
        <Link
          href="/security"
          className="inline-flex rounded-full bg-brand-800 px-5 py-3 text-sm font-bold text-white shadow-sm transition hover:bg-brand-900"
        >
          Set it up
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <form action={lookupAction} className="space-y-4">
        <div>
          <label htmlFor="bankCode" className="text-xs font-semibold text-muted">
            Bank
          </label>
          <select
            id="bankCode"
            name="bankCode"
            value={bankCode}
            onChange={(e) => setBankCode(e.target.value)}
            className="mt-1.5 w-full rounded-2xl bg-canvas px-4 py-3.5 text-sm font-semibold ring-1 ring-line outline-none focus:ring-2 focus:ring-brand-600"
          >
            <option value="">Choose your bank</option>
            {banks.map((b) => (
              <option key={b.code} value={b.code}>
                {b.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="accountNumber" className="text-xs font-semibold text-muted">
            Account number
          </label>
          <input
            id="accountNumber"
            name="accountNumber"
            inputMode="numeric"
            autoComplete="off"
            maxLength={10}
            placeholder="10 digits"
            value={accountNumber}
            onChange={(e) => setAccountNumber(e.target.value.replace(/\D/g, '').slice(0, 10))}
            className="tabular mt-1.5 w-full rounded-2xl bg-canvas px-4 py-3.5 text-lg font-bold tracking-wider ring-1 ring-line outline-none placeholder:text-sm placeholder:font-semibold placeholder:tracking-normal placeholder:text-subtle/70 focus:ring-2 focus:ring-brand-600"
          />
        </div>
        {!current && <Feedback state={lookup} />}
        {!current && (
          <Submit pending={looking} disabled={!bankCode || accountNumber.length !== 10}>
            Check account
          </Submit>
        )}
      </form>

      {current && !saved && (
        <form action={saveAction} className="space-y-3 rounded-2xl bg-brand-50 p-4 ring-1 ring-brand-200">
          <input type="hidden" name="bankCode" value={current.bank.code} />
          <input type="hidden" name="accountNumber" value={current.accountNumber} />
          <input type="hidden" name="accountName" value={current.accountName} />
          <p className="text-xs font-semibold text-muted">{current.bank.name} says this account belongs to</p>
          <p className="text-lg font-extrabold tracking-tight">{current.accountName}</p>
          {replacing && (
            <p className="text-xs text-warning-ink">
              For your safety, {holdLabel ? `withdrawals to a new account wait ${holdLabel}, and ` : ''}everyone who signs in to this store is
              told about the change.
            </p>
          )}
          <CodeInput allowRecovery />
          <Feedback state={save} />
          <Submit pending={saving}>Yes, this is my account. Save it</Submit>
        </form>
      )}
      <Feedback state={saved ? save : { status: 'idle' }} />
    </div>
  );
}

// ---- Automatic payouts --------------------------------------------------------------

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/**
 * Settings for automatic payouts. The page renders it with key={schedule.updatedAt},
 * so once a save (or turning off) comes back, it starts over showing the new state.
 */
export function AutoPayoutForm({
  state,
  currencies,
  hasAuthenticator,
}: {
  state: PayoutScheduleState;
  currencies: string[];
  hasAuthenticator: boolean;
}) {
  const s = state.schedule;
  const [frequency, setFrequency] = useState<string>(s?.frequency ?? 'weekly');
  const [currency, setCurrency] = useState<string>(s?.currency ?? currencies[0] ?? 'NGN');
  const [editing, setEditing] = useState(!s);
  const [save, saveAction, saving] = useActionState(savePayoutSchedule, { status: 'idle' });
  const [off, offAction, turningOff] = useActionState(turnOffPayoutSchedule, { status: 'idle' });
  const field = 'mt-1.5 w-full rounded-2xl bg-canvas px-4 py-3.5 text-sm font-semibold ring-1 ring-line outline-none focus:ring-2 focus:ring-brand-600';

  if (s && !editing) {
    return (
      <div className="space-y-3">
        <Feedback state={off} />
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setEditing(true)}
            className="touch-target flex-1 rounded-full bg-brand-50 py-2.5 text-sm font-bold text-brand-800 ring-1 ring-brand-200 hover:bg-brand-100"
          >
            Change
          </button>
          <form action={offAction} className="flex-1">
            <button
              disabled={turningOff}
              className="touch-target w-full rounded-full bg-white py-2.5 text-sm font-bold text-critical-ink ring-1 ring-line hover:bg-[#fde7e7] disabled:opacity-60"
            >
              Turn off
            </button>
          </form>
        </div>
      </div>
    );
  }

  if (!hasAuthenticator) {
    return (
      <div className="space-y-3 rounded-2xl bg-brand-50 p-4 ring-1 ring-brand-200">
        <KeyRound className="size-5 text-brand-800" aria-hidden />
        <p className="text-sm font-bold">Set up an authenticator app first</p>
        <p className="text-xs text-muted">Sending money out on a schedule needs a code from an app on your phone to switch on.</p>
        <Link href="/security" className="inline-flex rounded-full bg-brand-800 px-5 py-3 text-sm font-bold text-white shadow-sm hover:bg-brand-900">
          Set it up
        </Link>
      </div>
    );
  }

  return (
    <form action={saveAction} className="space-y-4">
      <div className={clsx('grid gap-3', frequency === 'weekly' ? 'grid-cols-2' : 'grid-cols-1')}>
        <div>
          <label htmlFor="frequency" className="text-xs font-semibold text-muted">
            How often
          </label>
          <select id="frequency" name="frequency" value={frequency} onChange={(e) => setFrequency(e.target.value)} className={field}>
            <option value="daily">Every day</option>
            <option value="weekly">Once a week</option>
          </select>
        </div>
        {frequency === 'weekly' && (
          <div>
            <label htmlFor="weekday" className="text-xs font-semibold text-muted">
              On
            </label>
            <select id="weekday" name="weekday" defaultValue={String(s?.weekday ?? 5)} className={field}>
              {WEEKDAYS.map((d, i) => (
                <option key={d} value={i + 1}>
                  {d}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
      <div className={clsx('grid gap-3', currencies.length > 1 ? 'grid-cols-[1fr_7rem]' : 'grid-cols-1')}>
        <div>
          <label htmlFor="minAmount" className="text-xs font-semibold text-muted">
            Only if there’s at least
          </label>
          <input
            id="minAmount"
            name="minAmount"
            inputMode="decimal"
            required
            defaultValue={s ? toDecimalString(s.minAmount, s.currency) : '5000'}
            className={clsx(field, 'tabular')}
          />
        </div>
        {currencies.length > 1 ? (
          <div>
            <label htmlFor="currency" className="text-xs font-semibold text-muted">
              Currency
            </label>
            <select id="currency" name="currency" value={currency} onChange={(e) => setCurrency(e.target.value)} className={field}>
              {currencies.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </div>
        ) : (
          <input type="hidden" name="currency" value={currency} />
        )}
      </div>
      <p className="text-xs text-muted">
        At 9:00 (Lagos) your available balance goes to your payout bank account, up to what your verification level allows in one withdrawal.
      </p>
      <CodeInput />
      <Feedback state={save} />
      <div className="flex gap-2">
        {s && (
          <button type="button" onClick={() => setEditing(false)} className="touch-target rounded-full px-5 text-sm font-bold text-muted hover:text-ink">
            Cancel
          </button>
        )}
        <Submit pending={saving}>{s ? 'Save changes' : 'Turn on automatic payouts'}</Submit>
      </div>
    </form>
  );
}
