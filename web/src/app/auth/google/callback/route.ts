import { timingSafeEqual } from 'node:crypto';
import { type NextRequest, NextResponse } from 'next/server';
import { ApiError, request as api } from '@/lib/api';
import { GOOGLE_ERRORS, OAUTH_COOKIE, OAUTH_COOKIE_PATH, type OAuthAttempt } from '@/lib/google';
import { type TokenPair, writeSession } from '@/lib/tokens';

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Google redirects here with a one-time code; the API exchanges and verifies it. */
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const done = (path: string) => {
    const res = NextResponse.redirect(new URL(path, request.url));
    res.cookies.set(OAUTH_COOKIE, '', { path: OAUTH_COOKIE_PATH, maxAge: 0 }); // one attempt, one use
    return res;
  };
  const fail = (code: string) => done(`/welcome?google=${code in GOOGLE_ERRORS ? code : 'failed'}`);

  if (params.get('error')) return fail('cancelled'); // e.g. access_denied on the consent screen
  let attempt: OAuthAttempt;
  try {
    attempt = JSON.parse(request.cookies.get(OAUTH_COOKIE)?.value ?? '');
  } catch {
    return fail('expired');
  }
  const state = params.get('state') ?? '';
  const code = params.get('code') ?? '';
  if (!code || !attempt?.state || !same(state, attempt.state)) return fail('expired');

  try {
    const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || request.headers.get('x-real-ip') || undefined;
    const result = await api<TokenPair & { sandboxCreated: boolean }>(
      { kind: 'none' },
      'POST',
      '/v1/auth/google',
      {
        code,
        codeVerifier: attempt.verifier,
        redirectUri: new URL('/auth/google/callback', request.url).toString(),
        nonce: attempt.nonce,
        device: `Web dashboard · ${(request.headers.get('user-agent') ?? 'browser').slice(0, 60)}`,
      },
      undefined,
      ip ? { 'X-Forwarded-For': ip } : undefined,
    );
    const res = done(result.sandboxCreated ? '/?welcome=sandbox' : '/');
    writeSession(res.cookies, result);
    return res;
  } catch (err) {
    return fail(err instanceof ApiError ? (err.code === 'google_code_invalid' || err.code === 'google_token_invalid' ? 'expired' : err.code) : 'failed');
  }
}
