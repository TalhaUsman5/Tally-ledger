import { createHash, randomBytes } from 'node:crypto';
import { type NextRequest, NextResponse } from 'next/server';
import { googleClientId, OAUTH_COOKIE, OAUTH_COOKIE_PATH, type OAuthAttempt } from '@/lib/google';

/**
 * Starts Google sign-in (OIDC authorization code + PKCE). `state` defends the
 * callback against CSRF, `nonce` binds the ID token to this attempt, and the
 * PKCE verifier means a stolen code is useless without this browser's cookie.
 */
export async function GET(request: NextRequest) {
  const clientId = googleClientId();
  if (!clientId) return NextResponse.redirect(new URL('/welcome', request.url));

  const attempt: OAuthAttempt = {
    state: randomBytes(16).toString('base64url'),
    nonce: randomBytes(16).toString('base64url'),
    verifier: randomBytes(32).toString('base64url'),
  };
  const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  auth.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: new URL('/auth/google/callback', request.url).toString(),
    response_type: 'code',
    scope: 'openid email profile',
    state: attempt.state,
    nonce: attempt.nonce,
    code_challenge: createHash('sha256').update(attempt.verifier).digest('base64url'),
    code_challenge_method: 'S256',
    prompt: 'select_account',
  }).toString();

  const res = NextResponse.redirect(auth);
  res.cookies.set(OAUTH_COOKIE, JSON.stringify(attempt), {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax', // sent on Google's top-level redirect back to us
    path: OAUTH_COOKIE_PATH,
    maxAge: 600,
  });
  return res;
}
