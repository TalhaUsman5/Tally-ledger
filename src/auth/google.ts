import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from 'jose';
import { AppError, Errors } from '../common/errors.js';

export const GOOGLE_OIDC = Symbol('GOOGLE_OIDC');

/** What we trust about a Google account, after verification. */
export interface GoogleIdentity {
  subject: string; // Google's stable account id (`sub`)
  email: string;
  emailVerified: boolean;
  name: string | null;
  givenName: string | null;
}

export interface GoogleCodeExchange {
  code: string;
  codeVerifier: string; // PKCE: proves this server started the sign-in
  redirectUri: string;
  nonce: string; // binds the ID token to this sign-in attempt
}

export interface GoogleOidcOptions {
  clientId: string;
  clientSecret: string;
  tokenEndpoint?: string;
  /** Google's signing keys; overridable so tests can sign their own tokens. */
  keys?: JWTVerifyGetKey;
  fetch?: typeof fetch;
}

const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const GOOGLE_KEYS = 'https://www.googleapis.com/oauth2/v3/certs';

/**
 * OpenID Connect with Google, authorization-code flow with PKCE.
 *
 * The browser only ever carries a one-time `code`. This server exchanges it
 * (with the client secret and the PKCE verifier) directly with Google, then
 * verifies the returned ID token itself: signature against Google's published
 * keys, issuer, audience (our client id), expiry and the nonce. Only then is
 * any of its claims believed.
 */
export class GoogleOidc {
  private readonly keys: JWTVerifyGetKey;
  private readonly fetch: typeof fetch;
  private readonly tokenEndpoint: string;

  constructor(private readonly opts: GoogleOidcOptions) {
    this.keys = opts.keys ?? createRemoteJWKSet(new URL(GOOGLE_KEYS));
    this.fetch = opts.fetch ?? fetch;
    this.tokenEndpoint = opts.tokenEndpoint ?? 'https://oauth2.googleapis.com/token';
  }

  async exchange(input: GoogleCodeExchange): Promise<GoogleIdentity> {
    let res: Response;
    try {
      res = await this.fetch(this.tokenEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: input.code,
          code_verifier: input.codeVerifier,
          redirect_uri: input.redirectUri,
          client_id: this.opts.clientId,
          client_secret: this.opts.clientSecret,
        }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new AppError(502, 'google_unavailable', 'Could not reach Google. Please try again.');
    }
    // A used, expired or forged code: Google answers 400 invalid_grant.
    if (!res.ok) throw Errors.unauthorized('Google sign-in failed. Please try again.', 'google_code_invalid');
    const body = (await res.json()) as { id_token?: unknown };
    if (typeof body.id_token !== 'string') throw Errors.unauthorized('Google sign-in failed. Please try again.', 'google_code_invalid');

    try {
      const { payload } = await jwtVerify(body.id_token, this.keys, {
        issuer: ISSUERS,
        audience: this.opts.clientId,
        algorithms: ['RS256'],
        clockTolerance: 30,
      });
      if (payload.nonce !== input.nonce) throw new Error('nonce mismatch');
      if (typeof payload.sub !== 'string' || typeof payload.email !== 'string') throw new Error('missing claims');
      return {
        subject: payload.sub,
        email: payload.email.trim().toLowerCase(),
        emailVerified: payload.email_verified === true,
        name: typeof payload.name === 'string' ? payload.name : null,
        givenName: typeof payload.given_name === 'string' ? payload.given_name : null,
      };
    } catch {
      throw Errors.unauthorized('Google sign-in could not be verified. Please try again.', 'google_token_invalid');
    }
  }
}
