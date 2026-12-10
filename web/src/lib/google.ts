import 'server-only';

/** Google sign-in is shown only when the dashboard has a client id (the API holds the secret). */
export const googleClientId = () => process.env.GOOGLE_CLIENT_ID?.trim() || undefined;

/** Short-lived cookie holding state, nonce and the PKCE verifier between the two redirects. */
export const OAUTH_COOKIE = 'tally_oauth';
export const OAUTH_COOKIE_PATH = '/auth/google';

export interface OAuthAttempt {
  state: string;
  nonce: string;
  verifier: string;
}

/** Error codes the welcome page explains (?google=<code>). */
export const GOOGLE_ERRORS: Record<string, string> = {
  cancelled: 'Google sign-in was cancelled.',
  expired: 'That Google sign-in expired or was already used. Please try again.',
  no_store: 'No store is linked to this Google account. Ask your marketplace for an invite.',
  sandbox_full: 'The demo has reached its limit of sandbox stores. Try one of the demo stores below.',
  google_email_unverified: 'Your Google account’s email address isn’t verified, so we can’t use it to sign you in.',
  google_account_mismatch: 'This email is already linked to a different Google account.',
  account_disabled: 'This account has been disabled.',
  rate_limited: 'Too many attempts. Wait a few minutes and try again.',
  api_unreachable: 'The ledger API isn’t responding. The free demo server takes about a minute to wake, so try again shortly.',
  failed: 'Google sign-in didn’t work. Please try again.',
};
