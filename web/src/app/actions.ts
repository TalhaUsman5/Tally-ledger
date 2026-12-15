'use server';

import { cookies, headers } from 'next/headers';
import { refresh } from 'next/cache';
import { redirect } from 'next/navigation';
import {
  anonymous,
  ApiError,
  request,
  asMarketplace,
  asVendor,
  me,
  type NewWithdrawal,
  type Order,
  type PayoutAccount,
  type Quote,
  type RecoveryCodes,
  type ResolvedAccount,
  type StepUp,
} from '@/lib/api';
import QRCode from 'qrcode';
import { DEMO_ACCOUNTS } from '@/lib/demo';
import { parseMajorInput } from '@/lib/money';
import { accessToken, devToolsEnabled } from '@/lib/session';
import { clearSession, REFRESH_COOKIE, writeSession, type TokenPair } from '@/lib/tokens';

export type ActionState<T = undefined> =
  | { status: 'idle' }
  | { status: 'ok'; message?: string; data?: T }
  | { status: 'error'; message: string; code?: string };

const CURRENCIES = new Set(['NGN', 'USD', 'GHS', 'KES', 'ZAR']);
const KEY = /^[A-Za-z0-9_\-:.]{8,255}$/;

function fail(err: unknown): { status: 'error'; message: string; code?: string } {
  if (err instanceof ApiError) return { status: 'error', message: friendly(err), code: err.code };
  console.error(err);
  return { status: 'error', message: 'Something went wrong. Please try again.' };
}

function friendly(err: ApiError): string {
  switch (err.code) {
    case 'insufficient_funds':
      return "That's more than your available balance.";
    case 'quote_expired':
      return 'That rate has expired. Get a fresh quote.';
    case 'request_in_progress':
      return 'Still working on your last request…';
    case 'amount_too_small':
      return 'That amount is too small to convert.';
    case 'account_not_found':
      return 'The bank couldn’t find that account. Check the number and the bank.';
    case 'account_name_mismatch':
      return 'The bank now gives a different name for this account. Check it again before saving.';
    case 'missing_payout_destination':
      return 'Add a bank account for payouts first.';
    case 'payout_account_on_hold':
      return 'Your payout account was changed recently, so withdrawals are paused until the safety hold ends.';
    case 'rate_limited':
      return 'Too many tries for now. Wait a while and try again.';
    case 'dispute_answered':
      return 'The marketplace has already answered the bank with what you sent.';
    case 'dispute_closed':
      return 'The bank has already decided this dispute.';
    case 'invalid_code':
      return 'That code didn’t work. Type the newest code your authenticator app shows.';
    case 'step_up_enrolment_required':
      return 'Set up an authenticator app first: this change needs a code from it.';
    case 'step_up_required':
      return 'That confirmation has expired. Enter a new code.';
    case 'recent_sign_in_required':
      return 'For your security, sign out and sign in again, then set up your authenticator app within 10 minutes.';
    case 'authenticator_exists':
      return 'An authenticator app is already set up.';
    case 'no_pending_authenticator':
      return 'Set-up took too long and expired. Start again.';
    case 'kyc_required':
      return 'Verify your identity before withdrawing.';
    case 'withdrawal_limit_exceeded':
      return `${err.message} See your limits under Verification.`;
    case 'checked_bank_account_required':
      return 'Add a payout bank account checked with your bank first: your BVN is matched against its name.';
    case 'bvn_not_found':
      return 'No one is registered with that BVN. Check the number.';
    case 'bvn_name_mismatch':
      return 'The name on this BVN doesn’t match the name on your payout bank account.';
    case 'identity_checks_unavailable':
      return 'Identity checks aren’t available yet. Ask your marketplace to verify you.';
    default:
      // Unexpected failures carry the request id, so a report leads straight to the logs.
      return err.status >= 500 && err.requestId ? `${err.message} (ref ${err.requestId})` : err.message;
  }
}

// ---- Session -----------------------------------------------------------------

export async function signIn(_: ActionState, formData: FormData): Promise<ActionState> {
  let email = String(formData.get('email') ?? '').trim();
  let password = String(formData.get('password') ?? '');
  // One-tap demo accounts: the password is filled in here, so it is never in the page.
  const demo = String(formData.get('demo') ?? '');
  if (demo && devToolsEnabled() && DEMO_ACCOUNTS.some((a) => a.email === demo)) {
    email = demo;
    password = process.env.LEDGER_DEMO_PASSWORD ?? 'tally-demo-2026';
  }
  if (!email || !password) return { status: 'error', message: 'Enter your email and password.' };
  let pair: TokenPair;
  try {
    const h = await headers();
    // Pass the visitor's address on, so the API's per-IP login limit counts
    // people, not this server (the API trusts it via TRUST_PROXY).
    const ip = h.get('x-forwarded-for')?.split(',')[0]?.trim() || h.get('x-real-ip') || undefined;
    pair = await request<TokenPair>(
      { kind: 'none' },
      'POST',
      '/v1/auth/login',
      { email, password, device: `Web dashboard · ${(h.get('user-agent') ?? 'browser').slice(0, 60)}` },
      undefined,
      ip ? { 'X-Forwarded-For': ip } : undefined,
    );
  } catch (err) {
    if (err instanceof ApiError && err.code === 'invalid_credentials') return { status: 'error', message: 'That email and password don’t match.' };
    if (err instanceof ApiError && err.code === 'rate_limited') return { status: 'error', message: 'Too many attempts. Wait a few minutes and try again.' };
    return fail(err);
  }
  writeSession(await cookies(), pair);
  redirect('/');
}

export async function signOut() {
  const jar = await cookies();
  const refreshToken = jar.get(REFRESH_COOKIE)?.value;
  // Revoke server-side too: deleting cookies alone would leave the token valid.
  if (refreshToken) await anonymous.post('/v1/auth/logout', { refreshToken }).catch(() => undefined);
  clearSession(jar);
  redirect('/welcome');
}

// ---- Money movements -----------------------------------------------------------
// Every form carries an Idempotency-Key generated in the browser when the form
// is rendered, so a double-click or a retried submission is the *same*
// request to the API and can't pay out twice.

export async function withdraw(_: ActionState<NewWithdrawal>, formData: FormData): Promise<ActionState<NewWithdrawal>> {
  const currency = String(formData.get('currency'));
  const key = String(formData.get('idempotencyKey'));
  const amount = parseMajorInput(String(formData.get('amount') ?? ''), currency);
  if (!CURRENCIES.has(currency) || !KEY.test(key)) return { status: 'error', message: 'Invalid request.' };
  if (!amount) return { status: 'error', message: 'Enter an amount greater than zero.' };
  try {
    const w = await asVendor.post<NewWithdrawal>(`/v1/me/withdrawals`, { currency, amount }, key);
    refresh();
    const message =
      w.status === 'failed'
        ? 'Paystack declined the transfer, so your balance was not touched.'
        : w.status === 'unknown'
          ? "We're confirming this one with Paystack. Your funds are held safely meanwhile."
          : 'Withdrawal on its way to your bank.';
    return { status: w.status === 'failed' ? 'error' : 'ok', message, data: w };
  } catch (err) {
    return fail(err);
  }
}

const ACCOUNT_NUMBER = /^\d{10}$/;

/** Step 1 of setting a payout account: ask the bank who holds it. Saves nothing. */
export async function lookupBankAccount(_: ActionState<ResolvedAccount>, formData: FormData): Promise<ActionState<ResolvedAccount>> {
  const bankCode = String(formData.get('bankCode') ?? '');
  const accountNumber = String(formData.get('accountNumber') ?? '').replace(/\s+/g, '');
  if (!bankCode) return { status: 'error', message: 'Choose your bank.' };
  if (!ACCOUNT_NUMBER.test(accountNumber)) return { status: 'error', message: 'Account numbers are 10 digits.' };
  try {
    return { status: 'ok', data: await asVendor.post<ResolvedAccount>('/v1/banks/resolve', { bankCode, accountNumber }) };
  } catch (err) {
    return fail(err);
  }
}

const CODE = /^(\d{6}|[A-Za-z0-9]{5}-?[A-Za-z0-9]{5})$/;
const readCode = (formData: FormData) => String(formData.get('code') ?? '').trim().replace(/\s+/g, '');

/** Swaps a code from the authenticator app (or a recovery code) for a single-use step-up token. */
async function stepUp(purpose: 'payout_account' | 'manage_security' | 'auto_payout', code: string): Promise<Record<string, string>> {
  const { token } = await asVendor.post<StepUp>('/v1/security/step-up', { purpose, code });
  return { 'X-Step-Up-Token': token };
}

/** Step 2: save it under the name the person just confirmed, with a fresh code. */
export async function savePayoutAccount(_: ActionState, formData: FormData): Promise<ActionState> {
  const bankCode = String(formData.get('bankCode') ?? '');
  const accountNumber = String(formData.get('accountNumber') ?? '');
  const accountName = String(formData.get('accountName') ?? '');
  const code = readCode(formData);
  if (!bankCode || !ACCOUNT_NUMBER.test(accountNumber) || !accountName) return { status: 'error', message: 'Invalid request.' };
  if (!CODE.test(code)) return { status: 'error', message: 'Enter the 6-digit code from your authenticator app.' };
  try {
    const { payoutAccount, changed } = await asVendor.put<{ payoutAccount: PayoutAccount; changed: boolean }>(
      '/v1/me/payout-account',
      { bankCode, accountNumber, accountName },
      await stepUp('payout_account', code),
    );
    refresh();
    if (!changed) return { status: 'ok', message: 'That’s already your payout account. Nothing changed.' };
    return {
      status: 'ok',
      message: payoutAccount.onHold
        ? `Saved. For your safety, withdrawals to the new account start ${new Date(payoutAccount.usableFrom).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lagos' })}.`
        : 'Saved. Withdrawals will go to this account.',
    };
  } catch (err) {
    return fail(err);
  }
}

// ---- Automatic payouts ---------------------------------------------------------------

/** Turns automatic payouts on or changes them: needs a fresh code, like any change to where money goes. */
export async function savePayoutSchedule(_: ActionState, formData: FormData): Promise<ActionState> {
  const currency = String(formData.get('currency') ?? 'NGN');
  const frequency = String(formData.get('frequency') ?? '');
  const weekday = Number(formData.get('weekday') ?? 0);
  const code = readCode(formData);
  if (!CURRENCIES.has(currency) || (frequency !== 'daily' && frequency !== 'weekly')) return { status: 'error', message: 'Invalid request.' };
  if (frequency === 'weekly' && !(weekday >= 1 && weekday <= 7)) return { status: 'error', message: 'Choose a day of the week.' };
  const minAmount = parseMajorInput(String(formData.get('minAmount') ?? ''), currency);
  if (!minAmount) return { status: 'error', message: 'Enter the smallest amount worth sending.' };
  if (!CODE.test(code)) return { status: 'error', message: 'Enter the 6-digit code from your authenticator app.' };
  try {
    await asVendor.put(
      '/v1/me/payout-schedule',
      { currency, frequency, ...(frequency === 'weekly' ? { weekday } : {}), minAmount },
      await stepUp('auto_payout', code),
    );
    refresh();
    return { status: 'ok', message: 'Saved. Payouts go at 9:00 (Lagos), starting with the next one.' };
  } catch (err) {
    return fail(err);
  }
}

/** Turning them off needs no code: it only stops money moving. */
export async function turnOffPayoutSchedule(): Promise<ActionState> {
  try {
    await asVendor.delete('/v1/me/payout-schedule');
    refresh();
    return { status: 'ok', message: 'Automatic payouts are off.' };
  } catch (err) {
    return fail(err);
  }
}

// ---- Disputes ----------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The vendor's side of a disputed sale; the marketplace sends it to the buyer's bank. */
export async function submitDisputeEvidence(_: ActionState, formData: FormData): Promise<ActionState> {
  const id = String(formData.get('disputeId') ?? '');
  const text = (k: string) => String(formData.get(k) ?? '').trim();
  const evidence = {
    customerName: text('customerName'),
    customerEmail: text('customerEmail'),
    serviceDetails: text('serviceDetails'),
    ...(text('customerPhone') ? { customerPhone: text('customerPhone') } : {}),
    ...(text('deliveryAddress') ? { deliveryAddress: text('deliveryAddress') } : {}),
    ...(text('deliveryDate') ? { deliveryDate: text('deliveryDate') } : {}),
  };
  if (!UUID.test(id)) return { status: 'error', message: 'Invalid request.' };
  if (evidence.customerName.length < 2) return { status: 'error', message: 'Enter the buyer’s name.' };
  if (!/^\S+@\S+\.\S+$/.test(evidence.customerEmail)) return { status: 'error', message: 'Enter the buyer’s email address.' };
  if (evidence.serviceDetails.length < 20) {
    return { status: 'error', message: 'Say what was sold and how it was delivered (at least a sentence): the bank decides on this.' };
  }
  try {
    await asVendor.put(`/v1/me/disputes/${id}/evidence`, evidence);
    refresh();
    return { status: 'ok', message: 'Sent to the marketplace. You can change it until they answer the bank.' };
  } catch (err) {
    return fail(err);
  }
}

// ---- Verification ------------------------------------------------------------------

export async function verifyBvn(_: ActionState, formData: FormData): Promise<ActionState> {
  const bvn = String(formData.get('bvn') ?? '').replace(/\s+/g, '');
  if (!/^\d{11}$/.test(bvn)) return { status: 'error', message: 'A BVN is 11 digits.' };
  try {
    const res = await asVendor.post<{ kycTier: number; tierName: string }>('/v1/me/kyc/bvn', { bvn });
    refresh();
    return { status: 'ok', message: `Done: ${res.tierName.toLowerCase()} (level ${res.kycTier}). You can withdraw now.` };
  } catch (err) {
    return fail(err);
  }
}

// ---- Sign-in security ------------------------------------------------------------

export type AuthenticatorSetupState = { secret: string; qrSvg: string; otpauthUri: string };

/** Starts setting up an authenticator app: a QR code to scan, or a key to type. */
export async function startAuthenticatorSetup(): Promise<ActionState<AuthenticatorSetupState>> {
  try {
    const setup = await asVendor.post<{ secret: string; otpauthUri: string }>('/v1/security/authenticator', {});
    const qrSvg = await QRCode.toString(setup.otpauthUri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    return { status: 'ok', data: { secret: setup.secret, otpauthUri: setup.otpauthUri, qrSvg } };
  } catch (err) {
    return fail(err);
  }
}

/** Finishes set-up with the first code; the recovery codes come back once. */
export async function confirmAuthenticator(_: ActionState<string[]>, formData: FormData): Promise<ActionState<string[]>> {
  const code = readCode(formData);
  if (!/^\d{6}$/.test(code)) return { status: 'error', message: 'Enter the 6-digit code the app shows.' };
  try {
    const res = await asVendor.post<RecoveryCodes>('/v1/security/authenticator/confirm', { code });
    return { status: 'ok', data: res.recoveryCodes };
  } catch (err) {
    return fail(err);
  }
}

export async function replaceRecoveryCodes(_: ActionState<string[]>, formData: FormData): Promise<ActionState<string[]>> {
  const code = readCode(formData);
  if (!CODE.test(code)) return { status: 'error', message: 'Enter a code from your authenticator app.' };
  try {
    const res = await asVendor.post<RecoveryCodes>('/v1/security/recovery-codes', {}, undefined, await stepUp('manage_security', code));
    return { status: 'ok', data: res.recoveryCodes };
  } catch (err) {
    return fail(err);
  }
}

export async function removeAuthenticator(_: ActionState, formData: FormData): Promise<ActionState> {
  const code = readCode(formData);
  if (!CODE.test(code)) return { status: 'error', message: 'Enter a code from your authenticator app.' };
  try {
    await asVendor.delete('/v1/security/authenticator', await stepUp('manage_security', code));
    refresh();
    return { status: 'ok', message: 'Authenticator app removed.' };
  } catch (err) {
    return fail(err);
  }
}

export async function requestQuote(_: ActionState<Quote>, formData: FormData): Promise<ActionState<Quote>> {
  const from = String(formData.get('from'));
  const to = String(formData.get('to'));
  const amount = parseMajorInput(String(formData.get('amount') ?? ''), from);
  if (!CURRENCIES.has(from) || !CURRENCIES.has(to)) return { status: 'error', message: 'Pick two currencies.' };
  if (from === to) return { status: 'error', message: 'Pick two different currencies.' };
  if (!amount) return { status: 'error', message: 'Enter an amount greater than zero.' };
  try {
    return { status: 'ok', data: await asVendor.post<Quote>(`/v1/me/fx-quotes`, { from, to, amount }) };
  } catch (err) {
    return fail(err);
  }
}

export async function convert(_: ActionState<Quote>, formData: FormData): Promise<ActionState<Quote>> {
  const quoteId = String(formData.get('quoteId'));
  const key = String(formData.get('idempotencyKey'));
  if (!KEY.test(key)) return { status: 'error', message: 'Invalid request.' };
  try {
    const q = await asVendor.post<Quote>(`/v1/me/fx-conversions`, { quoteId }, key);
    refresh();
    return { status: 'ok', message: 'Converted.', data: q };
  } catch (err) {
    return fail(err);
  }
}

// ---- Demo tools (fake Paystack only) -------------------------------------------

function requireDevTools() {
  if (!devToolsEnabled()) throw new Error('Dev tools are disabled');
}

const PRICES = [850_000, 1_250_000, 1_800_000, 2_450_000, 3_200_000, 4_500_000];

/** Runs a whole sale: order → Paystack charge + webhook → worker → fulfilment. */
export async function simulateSale(): Promise<ActionState> {
  requireDevTools();
  try {
    const vendorId = (await me.profile()).id;
    const amount = String(PRICES[Math.floor(Math.random() * PRICES.length)]);
    const order = await asMarketplace.post<Order>(
      '/v1/orders',
      { vendorId, currency: 'NGN', amount, buyerEmail: 'demo.buyer@example.com' },
      crypto.randomUUID(),
    );
    await asMarketplace.post(`/dev/paystack/charges/${order.paystackReference}/succeed`, { deliveries: 2 });
    await asMarketplace.post('/dev/jobs/run', {});
    await asMarketplace.post(`/v1/orders/${order.id}/fulfil`, {}, crypto.randomUUID());
    refresh();
    return { status: 'ok', message: 'Sale settled. It’s in your refund window now.' };
  } catch (err) {
    return fail(err);
  }
}

/** Pretends 8 days have passed so refund windows close and payouts release. */
export async function fastForward(): Promise<ActionState> {
  requireDevTools();
  await accessToken();
  try {
    const res = await asMarketplace.post<{ payoutsReleased: number }>('/dev/jobs/run', { now: new Date(Date.now() + 8 * 86_400_000).toISOString() });
    refresh();
    return { status: 'ok', message: `${res.payoutsReleased} payout${res.payoutsReleased === 1 ? '' : 's'} released.` };
  } catch (err) {
    return fail(err);
  }
}

/** Plays the buyer's bank: disputes the vendor's latest paid sale. */
export async function simulateChargeback(): Promise<ActionState> {
  requireDevTools();
  try {
    const vendorId = (await me.profile()).id;
    const orders = await asMarketplace.get<{ data: Order[] }>(`/v1/vendors/${vendorId}/orders`);
    const order = orders.data.find((o) => o.status !== 'awaiting_payment' && BigInt(o.amount) > BigInt(o.refundedAmount) + BigInt(o.disputedAmount));
    if (!order) return { status: 'error', message: 'Simulate a sale first.' };
    await asMarketplace.post(`/dev/paystack/charges/${order.paystackReference}/dispute`, { reason: 'fraud' });
    await asMarketplace.post('/dev/jobs/run', {});
    refresh();
    return { status: 'ok', message: 'The buyer’s bank disputed your latest sale. See Disputes.' };
  } catch (err) {
    return fail(err);
  }
}

/** Plays the bank deciding a dispute. */
export async function simulateDisputeOutcome(formData: FormData) {
  requireDevTools();
  await accessToken();
  const id = String(formData.get('disputeId') ?? '');
  const outcome = String(formData.get('outcome'));
  if (!UUID.test(id) || !['won', 'lost'].includes(outcome)) return;
  await asMarketplace.post(`/dev/paystack/disputes/${id}/${outcome}`, {});
  await asMarketplace.post('/dev/jobs/run', {});
  refresh();
}

/** Plays Paystack: settles a transfer, then runs the webhook worker. */
export async function simulateTransfer(formData: FormData) {
  requireDevTools();
  await accessToken();
  const id = String(formData.get('withdrawalId'));
  const outcome = String(formData.get('outcome'));
  if (!['success', 'failed'].includes(outcome)) return;
  await asMarketplace.post(`/dev/paystack/transfers/${id}/${outcome}`, {});
  await asMarketplace.post('/dev/jobs/run', {});
  refresh();
}
