# 0005. Short JWTs and rotating refresh tokens; web uses a backend-for-frontend

**Status:** Accepted

## Context
The first version authenticated only marketplaces (API keys). A phone app can't
hold an API key: anything shipped in an app can be extracted. Vendors need their
own sign-in, and the API must decide what each one may see and move.

## Decision
- **Access:** HS256 JWT, 15 minutes, claims `sub`, `tid`, `role`, `vid`. The guard
  re-reads the user on every request, so disabling an account takes effect
  immediately rather than when the token expires.
- **Refresh:** opaque random token, stored as a SHA-256 hash, rotated on every use.
  Presenting an already-rotated token revokes the whole sign-in (its family),
  except within 30 seconds of the rotation: parallel browser requests and retried
  mobile calls race on the same token, and logging people out for that would
  teach them to distrust the app (Auth0 calls this the reuse interval).
- **Roles:** `vendor` (only `/v1/me/*`, no vendor id in any path, so no
  IDOR), `ops` and `admin` (`/v1/ops/*`), plus `service` for API keys. Routes
  default to service-only, so a new route is closed until opened.
- **Mobile:** tokens in the OS keychain/keystore (SecureStore), one in-flight
  refresh shared by all requests.
- **Web:** the Next.js server is a backend-for-frontend. Tokens sit in httpOnly
  cookies the page's scripts cannot read; the proxy refreshes them before they
  expire; the API key is used only for marketplace actions (demo checkout,
  platform health).

## Consequences
- Revocation is immediate for disabled users and stolen refresh tokens, at the
  cost of one user lookup per request.
- The 30-second reuse window weakens theft detection inside that window only.
- OAuth/social sign-in is not implemented; it would issue the same token pair
  after the provider callback.
