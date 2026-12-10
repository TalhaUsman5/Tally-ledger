import { NextResponse, type NextRequest } from 'next/server';
import { ACCESS_COOKIE, clearSession, REFRESH_COOKIE, secondsLeft, writeSession, type TokenPair } from '@/lib/tokens';

const API = process.env.LEDGER_API_URL ?? 'http://localhost:3000';

/**
 * Keeps the vendor signed in: when the 15-minute access token is missing or
 * about to expire, trade the refresh token for a new pair before the page
 * renders. The new cookies go on the response (for the browser) and on the
 * forwarded request (so this render already uses them).
 */
export async function proxy(request: NextRequest) {
  const refreshToken = request.cookies.get(REFRESH_COOKIE)?.value;
  if (!refreshToken) return toWelcome(request);
  if (secondsLeft(request.cookies.get(ACCESS_COOKIE)?.value) > 60) return NextResponse.next();

  let pair: TokenPair | null = null;
  try {
    const res = await fetch(`${API}/v1/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) pair = (await res.json()) as TokenPair;
    else if (res.status === 401) return toWelcome(request, true);
  } catch {
    // API unreachable: let the page render its own "API offline" state.
    return NextResponse.next();
  }
  if (!pair) return NextResponse.next();

  // This render must already use the new token: rewrite the forwarded Cookie header.
  request.cookies.set(ACCESS_COOKIE, pair.accessToken);
  request.cookies.set(REFRESH_COOKIE, pair.refreshToken);
  const response = NextResponse.next({ request: { headers: request.headers } });
  writeSession(response.cookies, pair);
  return response;
}

function toWelcome(request: NextRequest, ended = false) {
  const url = new URL('/welcome', request.url);
  if (ended) url.searchParams.set('ended', '1');
  const response = NextResponse.redirect(url);
  clearSession(response.cookies);
  return response;
}

export const config = {
  matcher: ['/((?!welcome|auth/google|_next/static|_next/image|favicon.ico).*)'],
};
