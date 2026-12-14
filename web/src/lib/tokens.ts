/**
 * Session cookies, shared by the proxy (token refresh) and server actions
 * (sign-in, sign-out). No Next request APIs in here, so both can use it.
 */
import type { components } from './api-schema.gen';

export const ACCESS_COOKIE = 'tally_at';
export const REFRESH_COOKIE = 'tally_rt';

/** As returned by POST /v1/auth/login and /v1/auth/refresh (generated from the API's OpenAPI document). */
export type TokenPair = components['schemas']['TokenPairResponse'];

interface CookieWriter {
  set(name: string, value: string, options: Record<string, unknown>): unknown;
  delete(name: string): unknown;
}

const base = () => ({ httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax' as const, path: '/' });

export function writeSession(jar: CookieWriter, pair: TokenPair) {
  jar.set(ACCESS_COOKIE, pair.accessToken, { ...base(), expires: new Date(pair.accessTokenExpiresAt) });
  jar.set(REFRESH_COOKIE, pair.refreshToken, { ...base(), expires: new Date(pair.refreshTokenExpiresAt) });
}

export function clearSession(jar: CookieWriter) {
  jar.delete(ACCESS_COOKIE);
  jar.delete(REFRESH_COOKIE);
}

/** Seconds until the JWT's exp claim (not verified: the API does that). 0 if unreadable. */
export function secondsLeft(jwt: string | undefined): number {
  try {
    const payload = JSON.parse(atob(jwt!.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/')));
    return Math.max(0, payload.exp - Math.floor(Date.now() / 1000));
  } catch {
    return 0;
  }
}
