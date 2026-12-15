# Design: an idempotent, multi-currency double-entry ledger

This service is the money core of a multi-vendor marketplace. Buyers pay through Paystack, funds sit in escrow until delivery, vendors earn into a refund window, then withdraw to their bank. Every kobo is accounted for with double entry, and nothing moves twice, however often a client, a webhook or a worker retries.

- [1. Principles](#1-principles)
- [2. Chart of accounts](#2-chart-of-accounts)
- [3. Money flows as journal entries](#3-money-flows-as-journal-entries)
- [4. Schema and database-enforced invariants](#4-schema-and-database-enforced-invariants)
- [5. Posting algorithm and concurrency](#5-posting-algorithm-and-concurrency)
- [6. Idempotency, in three layers](#6-idempotency-in-three-layers)
- [7. Paystack integration](#7-paystack-integration)
- [8. Escrow, refund window and refunds](#8-escrow-refund-window-and-refunds)
- [9. Multi-currency and FX](#9-multi-currency-and-fx)
- [10. Reconciliation](#10-reconciliation)
- [11. Trade-offs and alternatives considered](#11-trade-offs-and-alternatives-considered)
- [12. Production hardening not done here](#12-production-hardening-not-done-here)
- [13. Vendor dashboard (`web/`)](#13-vendor-dashboard-web)
- [14. Users, auth and roles](#14-users-auth-and-roles)
- [15. Rate limiting with Redis](#15-rate-limiting-with-redis)
- [16. Notifications](#16-notifications)
- [17. Mobile app (`mobile/`)](#17-mobile-app-mobile)
- [18. Deployment and CI](#18-deployment-and-ci)

Individual decisions, with their costs, are recorded as ADRs in [docs/adr/](adr/).

## 1. Principles

1. **Postgres is the single source of truth.** No money state lives in Redis, in memory or with the provider alone.
2. **The ledger is append-only.** Mistakes are corrected with reversing entries; history is never edited.
3. **Money is `bigint` minor units.** No floats from the HTTP body (amounts are strings) through to the database (`BIGINT`). Every division states its rounding.
4. **The database enforces the invariants itself.** Application checks give good error messages; constraints and triggers make bad states impossible to commit, whoever writes the SQL.
5. **Every money movement has a deterministic idempotency key** derived from the business event, unique-indexed and written in the same transaction as the postings.
6. **Never call an external service inside a database transaction**, and never treat "I don't know" (a timeout) as "it failed".

## 2. Chart of accounts

Accounts are per tenant and per currency. A journal can only balance within one currency.

| Account | Type | Balance mode | Purpose |
|---|---|---|---|
| `escrow:order:{id}` | liability | eager, ≥ 0 | Buyer money held for one order |
| `vendor:{id}:pending` | liability | eager, ≥ 0 | Vendor earnings inside the refund window |
| `vendor:{id}:available` | liability | eager, ≥ 0 | Withdrawable vendor money |
| `system:paystack_balance` | asset | lazy | Money Paystack holds for us |
| `system:paystack_fees` | expense | lazy | Processing fees on charges |
| `system:commission_revenue` | revenue | lazy | Marketplace commission |
| `system:clearing:withdrawals` | liability | lazy | Vendor money in flight to a bank |
| `system:clearing:refunds` | liability | lazy | Buyer money in flight back to a card |
| `system:fx_trading` | equity | lazy | Platform position per currency from conversions |
| `ext:*` | any | eager | Caller-defined accounts for the generic journal API |

**Wallets are liabilities.** A vendor's balance is money the platform owes them.

**Sign convention:** one signed `amount` column, `+` = debit, `−` = credit. A journal balances when `SUM(amount) = 0` per currency. The balance shown to users is in the account's normal direction (`+1` for asset/expense, `−1` otherwise).

**Eager vs lazy.** Eager accounts keep a balance row that is row-locked and updated on every posting; that is what makes the `balance ≥ 0` check race-free. System accounts are touched by nearly every transaction: locking them would serialize the whole platform on one row. They are lazy instead: no balance row, no lock, balance = `SUM(postings)`. They never need an overdraft check (a `CHECK` makes `lazy ⇒ allow_negative`).

## 3. Money flows as journal entries

Worked example: a ₦25,000 order, 10% commission, Paystack fee ₦375, a ₦5,000 refund inside the window, then a ₦10,000 withdrawal. This is exactly what `npm run demo` does.

| # | Event (journal key) | Debit | Credit |
|---|---|---|---|
| 1 | Charge verified (`charge:{ref}`) | paystack_balance 24,625 · paystack_fees 375 | escrow:order 25,000 |
| 2 | Order fulfilled (`settle:{order}`) | escrow:order 25,000 | vendor:pending 22,500 · commission 2,500 |
| 3 | Refund in window (`refund:{id}:hold`) | vendor:pending 4,500 · commission 500 | clearing:refunds 5,000 |
| 4 | Refund processed (`refund:{id}:complete`) | clearing:refunds 5,000 | paystack_balance 5,000 |
| 5 | Window ends (`payout_release:{hold}`) | vendor:pending 18,000 | vendor:available 18,000 |
| 6 | Withdrawal held (`withdrawal:{id}:hold`) | vendor:available 10,000 | clearing:withdrawals 10,000 |
| 7 | Transfer succeeded (`withdrawal:{id}:complete`) | clearing:withdrawals 10,000 | paystack_balance 10,000 |
| 7′ | …or transfer failed (`withdrawal:{id}:release`) | *exact reversal of 6* | |
| 8 | FX NGN→USD (`fx:{quote}`) | vendor:available(NGN) · fx_trading(USD) | fx_trading(NGN) · vendor:available(USD) |

Every intermediate state is a real balance in a real account. There is no mutable "status" column standing in for money. "How much is in flight to banks right now?" is the balance of `clearing:withdrawals`.

## 4. Schema and database-enforced invariants

See [`migrations/001_ledger_core.sql`](../migrations/001_ledger_core.sql).

| Invariant | Enforced by |
|---|---|
| Every journal sums to zero per currency, with ≥ 2 legs | `DEFERRABLE INITIALLY DEFERRED` constraint trigger, checked at `COMMIT` |
| A posting's currency equals its account's currency | Composite FK `(account_id, currency) → accounts(id, currency)` |
| Postings and journals cannot be updated, deleted or truncated | Row and statement triggers (and, in production, a DB role without those grants) |
| Postings can't be appended to an old journal later | `BEFORE INSERT` trigger: the journal's `created_txid` must equal `txid_current()` |
| A journal's accounts all belong to its tenant | Same trigger |
| Guarded accounts never go negative | `CHECK (allow_negative OR balance >= 0)` on `account_balances` |
| Each eager account's postings are numbered 1..n with no gaps | `UNIQUE (account_id, account_version)` |
| A journal is reversed at most once | Partial unique index on `reverses_id` |
| A money movement happens once per business event | `UNIQUE (tenant_id, idempotency_key)` on `journal_entries` |

`test/ledger.spec.ts` bypasses the service and writes raw SQL to prove each of these holds on its own.

## 5. Posting algorithm and concurrency

`LedgerService.post(sql, input)` always runs **inside the caller's transaction**, so the journal commits atomically with the business change that caused it (order → paid, withdrawal row created, quote marked used).

1. Validate: ≥ 2 non-zero lines, accounts exist in this tenant, balanced per currency.
2. `INSERT … ON CONFLICT (tenant_id, idempotency_key) DO NOTHING`. If the key exists, compare the request hash: same → return the original journal (replay); different → `422 idempotency_key_reused`. A concurrent transaction with the same key makes this insert **wait on the unique index** until the first commits or rolls back, so same-key requests run one after another without any extra lock.
3. `SELECT … FROM account_balances WHERE account_id = ANY($1) ORDER BY account_id FOR UPDATE`. Locking in a fixed order means two journals over the same accounts can't deadlock.
4. Apply lines in memory, check floors, then insert all postings with one `unnest` statement and update all balances with one `UPDATE … FROM unnest`. About five statements however many legs, so locks are held for as short a time as possible.
5. Insert an outbox row in the same transaction.

**Isolation level: READ COMMITTED plus explicit row locks.** The only invariant that depends on concurrent state is the floor on a balance, and the row lock protects exactly that. SERIALIZABLE would also be correct, but under contention it trades explicit waits for serialization failures and retry storms. `Database.tx` still retries `40001`/`40P01` with jitter as a safety net.

**Proven by tests:** 50 concurrent ₦100 debits against ₦1,000 → exactly 10 succeed and the version chain is 1..11; 40 opposite-direction transfers → no deadlocks; a property-based test runs random concurrent transfers and checks the invariants after each run.

## 6. Idempotency, in three layers

| Layer | Key | What it protects against | Where |
|---|---|---|---|
| HTTP | `Idempotency-Key` header, per tenant | Client retries, double taps, network retries | `IdempotencyInterceptor`, `idempotency_requests` |
| Domain / ledger | Derived from the business event: `charge:{ref}`, `settle:{order}`, `withdrawal:{id}:hold`, `fx:{quote}` | Webhook redelivery, worker retries, crashes, bugs | `journal_entries` unique index; `UNIQUE (tenant_id, idempotency_key)` on orders/refunds/withdrawals |
| Provider | Withdrawal id as the Paystack transfer `reference` | Our own retry after a timeout | Paystack rejects duplicate transfer references |

**HTTP behaviour (the Stripe pattern):**

- new key → run the handler and store the response;
- same key and body → replay the stored response (header `Idempotent-Replayed: true`);
- same key, different body → `422`;
- same key still running → `409`;
- a stale lock (crashed request) → take it over;
- 4xx responses are stored, because they are the answer for that request;
- 5xx responses release the key so the client can retry.

**The HTTP layer is not what stops double spending; the ledger key is.** The HTTP table cannot commit in the same transaction as every downstream write, especially when a provider call sits in the middle. So every step below it is idempotent on its own deterministic key. If the HTTP record were lost, a retry would still post nothing twice.

**Why not Redis for idempotency?** Redis can't take part in the Postgres transaction. "Key saved, write failed" or "write committed, key lost" is exactly the window being closed. Redis is a good fit for rate limits, FX rate caching and a job queue, not for this.

## 7. Paystack integration

**Webhooks** (`WebhooksService`):

1. Verify `x-paystack-signature` = HMAC-SHA512(raw body, secret key) with `timingSafeEqual`. The raw body is captured by Nest's `rawBody` option, because re-serialized JSON wouldn't match the signature.
2. `INSERT … ON CONFLICT DO NOTHING` into `webhook_events` (dedupe on `event:data.id`), then return `200` immediately.
3. A worker claims events with a lease (`FOR UPDATE SKIP LOCKED`, `locked_until`) and exponential backoff.
4. **Handlers never trust the webhook body.** `charge.success` calls `GET /transaction/verify/:reference` and checks status, amount and currency against the order before crediting escrow. A mismatch becomes a reconciliation exception, not a credit.
5. Transfer events trigger `syncFromProvider`, which applies whatever Paystack reports *now*. A late `transfer.success` after a `reversed` can't move a transfer backwards.

**Withdrawal state machine:**

```mermaid
stateDiagram-v2
  [*] --> funds_held: hold journal (fails here if insufficient)
  funds_held --> transfer_pending: Paystack accepted
  funds_held --> failed: definite rejection (verify finds nothing) / hold reversed
  funds_held --> unknown: timeout / 5xx
  unknown --> transfer_pending: verify says pending, or resubmitted (same reference)
  unknown --> completed: verify says success
  transfer_pending --> completed: success
  transfer_pending --> failed: failed / hold reversed
  transfer_pending --> reversed: reversed / hold reversed
  completed --> reversed: bank returned funds / vendor re-credited
```

The hold is released **only on a definite failure**. On a timeout the money stays in `clearing:withdrawals` until `verifyTransfer` gives an answer. If Paystack has never seen the reference, resubmitting is safe because the reference is unique.

**Refunds are different on purpose.** Paystack's refund API accepts no client reference, so a timed-out refund request **cannot** be safely retried. It might refund twice. The refund goes to `needs_review`, a `recon_exceptions` row is written, and the payout for that order stays blocked until a human resolves it.

**Assumptions to check against Paystack's current docs before going live:** the exact fields in refund webhook payloads (the code matches on `data.id` and also polls `GET /refund/:id`), and the error text for a duplicate transfer reference (the code doesn't depend on it: any rejection is double-checked with `verifyTransfer` before funds are released).

## 8. Escrow, refund window and refunds

```mermaid
stateDiagram-v2
  [*] --> awaiting_payment
  awaiting_payment --> paid: charge verified / escrow credited
  paid --> paid: refund from escrow
  paid --> settled: fulfil / escrow → vendor:pending + commission, payout hold created
  settled --> settled: refund in window / claw back pro rata
  settled --> [*]: release_at passed / vendor:pending → vendor:available
```

- **Each order gets its own escrow account**, floored at zero. Over-refunding an order is impossible at the database level, not just in application code.
- **Delayed payout:** settlement creates a `payout_holds` row with `release_at = now + tenant.payout_hold_seconds`. A worker releases due holds one per transaction, using `SKIP LOCKED`.
- **Refund while paid:** escrow → `clearing:refunds`.
- **Refund while settled (within the window):** clawed back from `vendor:pending` and `commission_revenue`, pro rata to the original split. Naive per-refund rounding drifts (three refunds of ⅓ don't add up). `splitRefund` computes the cumulative commission that should have been returned after this refund and takes the difference. However a refund is sliced, a full refund returns exactly the vendor share and exactly the commission. A property-based test checks this with 500 random cases.
- **After release:** refunds are refused (`409 refund_window_closed`). A real platform would then debit the vendor's available balance or open a vendor receivable; that is a business policy, so it's left out.
- **Race safety:** a refund and the payout release both lock the hold row. Release skips holds that have an in-flight refund, and fulfilment refuses while a refund is in flight. Otherwise a refund that later failed would return money to an escrow account that had already been emptied.

## 9. Multi-currency and FX

- Each account has exactly one currency. Journals balance **per currency**, which the deferred trigger checks with `GROUP BY currency`.
- `currencies` holds the minor-unit exponent; every currency supported here has exponent 2.
- **Two-step FX:** a quote locks the rate and both amounts for a short TTL. Executing it posts four legs through `system:fx_trading` in each currency. The quote id is the idempotency key, so a quote can execute at most once.
- Rates are exact fractions (`bigint` numerator and denominator). Conversion is `floor(amount × num × 10^expTo / (den × 10^expFrom))`. The spread is the platform's margin and builds up in the FX trading accounts.

## 10. Reconciliation

`GET /v1/reconciliation` runs these checks; each returns the rows that break it:

| Check | Meaning |
|---|---|
| `trial_balance` | All postings sum to zero per currency |
| `balance_cache` | Each cached balance and version equals the sum and count of its postings |
| `version_chain` | Running balances are 1..n and add up |
| `escrow` | Paid orders hold `amount − refunds`; settled orders hold 0 |
| `vendor_pending` | Equals the unreleased remainder of payout holds |
| `withdrawals_clearing` / `refunds_clearing` | Equal the sum of in-flight withdrawals and refunds |

Every e2e test ends with all checks passing.

**External reconciliation** (built next, same diff-and-report shape) checks three sources against each other: Paystack transactions, transfers and refunds against our references; Paystack settlement payouts against `system:paystack_balance` and the bank statement. Each difference becomes a `recon_exceptions` row with an owner, and it is fixed by a correcting journal, never an edit.

## 11. Trade-offs and alternatives considered

| Alternative | Why not here |
|---|---|
| A mutable `balance` column without postings | No audit trail, no way to reconcile, no proof of correctness |
| Always computing balances with `SUM()` | Can't enforce "no overdraft" without locking anyway; slow for wallets |
| SERIALIZABLE everywhere | Correct, but retries become unpredictable under contention; explicit locks say what is protected |
| Redis locks or idempotency | Can't commit atomically with Postgres; Postgres row locks are already correct |
| Kafka or event sourcing as the source of truth | Too much operational cost at this scale; the outbox provides events |
| A specialised ledger DB (e.g. TigerBeetle) | Worth it far beyond what one Postgres can handle; needs a second system of record |
| ORM (Prisma or TypeORM) for the ledger core | Need `FOR UPDATE`, `ON CONFLICT`, `unnest`, deferred constraints and tight transaction control; plain SQL is clearer here |
| `@nestjs/idempotency` and `@nestjs/outbox` | Reasonable for ordinary endpoints. They are hand-written here because the ledger's idempotency must live in the same transaction as the postings, and the point of this repo is to show how that works |

**A gotcha worth knowing:** lazy balances must not be "snapshotted as of posting id N". Identity values are assigned at insert time but become visible at commit time, so a transaction holding id N−1 can commit after the snapshot and be missed forever. A correct snapshot uses a safety lag past the longest transaction, or the commit-ordered LSN. This repo avoids snapshots and computes lazy balances with an indexed `SUM`.

## 12. Production hardening not done here

- **Database roles:** the app connects as a role with `INSERT`/`SELECT` only on `postings` and `journal_entries`; migrations run as the owner. Add row-level security on `tenant_id`, with `SET LOCAL app.tenant_id` per transaction.
- **Auth:** JWT + RBAC is built (§14). Still to do: OAuth/social sign-in (it would issue the same token pair after the provider callback), MFA for ops and admin, a per-device session list so a vendor can sign out a lost phone, and asymmetric signing (RS256/EdDSA with key rotation) once more than one service verifies tokens.
- **Webhooks:** per-tenant Paystack keys with a route per tenant; optional IP allowlist; alert on old unprocessed events.
- **Scale:** monthly range partitions on `postings`; read replicas for statements; shard hot system accounts if their insert rate becomes the limit.
- **Jobs:** move the in-process pollers to BullMQ (Redis) or a separate worker deployment, keeping the same SKIP LOCKED claims.
- **Retention:** expire old `idempotency_keys`, `refresh_tokens` and delivered `notifications` with a nightly job.
- **Observability:** metrics on journal rate, lock waits, webhook lag, in-flight clearing balances and recon breaks; alert on any break.
- **Disputes and chargebacks:** a `dispute` flow that freezes escrow or pending, and a vendor receivable when funds have already been paid out.

## 13. Vendor dashboard (`web/`)

The dashboard is a client of the public API, with no private database access. It shows what the ledger makes possible.

- **Read models, not ledger queries in the UI.** `PortalService` serves vendor-shaped views. Activity is one row per journal and currency, with the available and pending deltas, so a payout release shows as a neutral "pending → available" move rather than as income. Earnings are monthly aggregates. Payouts are holds with their release times. Activity pages with a keyset cursor `(effective_at, journal_id, currency)`, so new postings never shift a page.
- **Accounting date vs. record date.** Journals carry `effective_at`. The demo history (`scripts/seed-demo.ts`) is imported in chronological order through `LedgerService` with backdated `effective_at`, so every invariant and recon check applies to it exactly as to live traffic.
- **The BFF holds the vendor's session.** The vendor signs in with email and password; the Next.js server keeps the token pair in httpOnly, SameSite=Lax cookies (Secure in production) that the page's scripts can't read, and calls `/v1/me/*` as the vendor. `src/proxy.ts` swaps the refresh token for a new pair when the access token has under a minute left, rewriting the forwarded cookies so the same render already uses the new token. The marketplace API key stays on the server for marketplace actions only (the demo checkout and platform health). On sign-in the server passes the visitor's IP in `X-Forwarded-For` so the API's per-IP login limit counts people, not the web server.
- **Idempotency starts in the browser.** A form creates its key lazily on first submit (not during render, which would break hydration) and keeps it until the API answers definitively. Retrying after a timeout reuses the key; correcting the amount after a validation error gets a new one, because the API stores 4xx responses per key.
- **Cache Components.** Every page streams its static shell immediately and its ledger data inside `<Suspense>`. Mutations call `refresh()`, so balances never come from a stale cache.

## 14. Users, auth and roles

API keys authenticate a marketplace (role `service`). People get user accounts: `vendor` (bound to one vendor), `ops` and `admin`. A database CHECK keeps that binding honest: `role = 'vendor'` if and only if `vendor_id` is set.

- **Access token:** HS256 JWT, 15 minutes, claims `sub`, `tid` (tenant), `role`, `vid` (vendor), fixed issuer and audience. The guard re-reads the user on every request, so a disabled account is locked out on its next call, not when its token expires.
- **Refresh token:** 32 random bytes, stored as a SHA-256 hash with a `family_id` per sign-in, rotated on every refresh. A rotated token coming back more than 30 seconds later revokes the whole family (likely theft). Within 30 seconds it gets a fresh pair, because parallel browser requests and retried mobile calls legitimately race on the same token. Logout revokes the family.
- **Passwords:** scrypt (N=2^15, r=8, p=1) from `node:crypto`. Unknown emails are checked against a dummy hash so they take as long as wrong passwords, and both return the same error.
- **Authorisation:** routes are closed by default (service only) and opened per role with `@Access(...)`. Vendors reach only `/v1/me/*`, where the vendor comes from the token, so there is no id in the path to swap (no IDOR). Ops and admin reach `/v1/ops/*`. Tenant isolation applies to every role.
- **Idempotency per principal:** a user's `Idempotency-Key` is scoped to that user, so two vendors can't collide on, or replay, each other's keys.

### Sign in with Google (OIDC)

Stores are onboarded by the marketplace, so there is no public sign-up: Google is a second way for an *invited* user to prove who they are, plus a demo-only sandbox.

```
browser ──/auth/google──▶ dashboard: state, nonce, PKCE verifier → httpOnly cookie (path /auth/google, 10 min)
        ──302──▶ Google consent ──302 ?code&state──▶ /auth/google/callback: state matches cookie?
dashboard ──POST /v1/auth/google {code, verifier, nonce, redirectUri}──▶ API
API ──code + client secret + verifier──▶ Google token endpoint ──▶ ID token
API verifies the ID token (RS256 vs Google's JWKS, iss, aud = our client id, exp, nonce) → link or create → our own token pair
```

- **Who holds what:** the client secret lives only in the API. The browser carries a one-time code; without the PKCE verifier (in this browser's httpOnly cookie) and the secret, a stolen code is useless. `state` stops a forged callback (login CSRF); `nonce` stops an ID token from another sign-in being replayed into this one.
- **Linking:** identities are keyed by Google's stable `sub` in `user_identities`, never by email, because addresses change hands. The first sign-in links to an existing user only if Google says the email is **verified**; an unverified email is refused outright, since it would let anyone claim an invited user's account. A user can have one Google account; a different one presenting the same email gets 409.
- **Sandbox stores (demo only):** if no user matches and the tenant has `sandbox_signups` (the demo marketplace does; a real one wouldn't), the API creates a store flagged `sandbox`, a Google-only user (no password) and two months of sample history through the same ledger import as the demo seed, all in one transaction. It runs only with the fake payment provider, is capped per tenant (`SANDBOX_STORE_LIMIT`) and per IP (5 a day), and takes the tenant row `FOR NO KEY UPDATE`, which serialises creations so the cap holds without blocking the tenant's other writes (their foreign keys take `KEY SHARE`).
- **Races:** a transaction-scoped advisory lock on the Google `sub` serialises concurrent first sign-ins (double click, two tabs), so one account is never linked twice or given two stores; a test fires four at once.
- **Not done:** the mobile app (Google no longer allows sign-in inside Expo Go; it needs a development build and an Android client id), and account settings to unlink Google or add a password.

## 15. Rate limiting with Redis

Fixed-window counters in Redis, incremented and given their expiry atomically by one Lua script. Login: 5 attempts per 15 minutes per email and 30 per IP; a successful login clears the email counter. Withdrawals: 10 per hour per vendor. Limited requests get 429 with `Retry-After`, and a 429 is never stored as an idempotency key's answer, so the retry after the wait goes through.

Redis is not trusted with anything that affects money (§6), and the limiter fails open: if Redis is down, requests pass and the outage shows in `/health/ready`. Scrypt still makes password guessing slow while it lasts. A bank might fail closed for login; for a marketplace, locking every vendor out during a cache outage is the worse failure.

## 16. Notifications

```
journal posted ──(same tx)──▶ outbox ──relay (same tx)──▶ notifications ──push job──▶ Expo ──receipts job──▶ disable dead tokens
```

- The relay turns `ledger.journal_posted` outbox rows into user-facing notifications (sale settled, payout released, refund started, withdrawal paid out / failed / reversed) for every user of the affected vendor, in one transaction with marking the outbox row relayed. A unique `(outbox_id, user_id)` makes relay retries harmless.
- The push job claims pending notifications with a lease (`push_locked_until`), sends outside any transaction (no locks held over the network), and records Expo tickets. The receipts job later reads Expo's receipts and disables tokens Expo reports as `DeviceNotRegistered`.
- The in-app feed (`GET /v1/me/notifications`) is the source of truth; push is a best-effort copy. A notification can be re-sent after a crash between sending and recording, so the text is written to be harmless if it arrives twice.

## 17. Mobile app (`mobile/`)

Expo SDK 58 with Expo Router, for vendors. It calls the API directly, so it uses user tokens, never an API key.

- **Session:** tokens in SecureStore (Keychain / Keystore, this device only). Refresh happens proactively 30 seconds before expiry, and concurrent requests share one in-flight refresh, so the app never races itself into reuse detection. `Stack.Protected` routes switch between the signed-in and signed-out stacks.
- **Money actions:** the same idempotency-key lifecycle as the web forms: create on first submit, keep across network errors, 5xx, `request_in_progress` and 429, replace after a definite answer or when the amount or currency changes. Copy after an unknown outcome says plainly that tapping again can't pay twice. Withdrawals can require Face ID or fingerprint first (a development build is needed for Face ID on iOS; Expo Go does not support it).
- **Data:** TanStack Query with explicit invalidation after money moves, and polling only while a withdrawal is in flight. Money is formatted by an exact `bigint` formatter instead of `Intl`, because Hermes' `Intl` support varies by platform.
- **Push:** the app registers its Expo push token with `/v1/me/devices` after sign-in and removes it on sign-out; tapping a notification opens the screen named in its data.
- **Updates:** EAS Update with `runtimeVersion` policy `appVersion`, so an OTA update only reaches binaries with the same native code. Build profiles: `development` (dev client), `preview` (internal APK, channel `preview`) and `production`.

## 18. Deployment and CI

- **Images:** `Dockerfile` (API) and `web/Dockerfile` (Next.js standalone). Both are multi-stage, run as the unprivileged `node` user and have a `HEALTHCHECK` on liveness only. Readiness (`/health/ready`: Postgres required, Redis reported) is for the load balancer: a database outage should take an instance out of rotation, not restart it in a loop.
- **Release step:** `node dist/migrate-cli.js` runs once per deploy before the new version takes traffic. Migrations are additive and the runner holds an advisory lock, so two release jobs can't interleave. Hosts with no release step (Render's free tier) set `MIGRATE_ON_START=true` instead: each instance migrates on boot under the same lock, through `MIGRATION_DATABASE_URL` (a direct connection) when the app's own URL goes through a transaction pooler.
- **Config guard rails:** production refuses to start without a 32+ character `JWT_SECRET`, and refuses the fake Paystack (whose `/dev` endpoints mark charges paid) unless `ALLOW_FAKE_PAYSTACK=true` is set for a demo. `TRUST_PROXY` must name the real proxy hops, or clients could spoof their IP to the login limiter.
- **Running many instances:** the API keeps no state of its own, so it scales out behind a load balancer. Idempotency keys, locks and job claims all live in Postgres; rate-limit counters live in Redis; any instance can verify any token. Time decisions that must agree across instances (payout release, refresh-token expiry and the reuse window) use the database clock, not each server's, and JWT verification allows 30 seconds of skew. At many instances, put PgBouncer (transaction mode) in front of Postgres; migrations hold a session-level advisory lock, so they connect directly.
- **Limits, by design:** one Postgres primary is the coordination point, which is what makes exactly-once money movement simple. Write capacity and availability are those of that primary (use managed failover; shard by tenant later). Multi-region active-active would need the balance check coordinated across regions and is out of scope. Splitting the ledger into its own service would replace single transactions with sagas, with the outbox feeding a broker.
- **`docker-compose.prod.yml`:** the production-shaped stack (Postgres, Redis, migrate, API, web) for trying a deploy locally, plus an opt-in `seed` service for demo data.
- **CI:** GitHub Actions runs the API typecheck, build and the full test suite against Postgres and Redis service containers; lints, typechecks and builds the web app; lints, typechecks and runs `expo-doctor` on the mobile app; and builds both images. A second workflow publishes OTA updates to the `preview` channel when `EXPO_TOKEN` is configured.

## 19. State machines and the status log

Orders, payout holds, refunds and withdrawals each have a lifecycle, declared once in
[`src/marketplace/state-machines.ts`](../src/marketplace/state-machines.ts) and enforced by
Postgres ([`migrations/005_state_machines.sql`](../migrations/005_state_machines.sql)):

- `status_transitions_allowed` lists every legal move (a NULL `from_status` is a legal
  initial status). A `BEFORE INSERT OR UPDATE OF status` trigger refuses anything else,
  whichever code path tries it: a service, a script, a hand-typed `UPDATE` in psql.
  A test fails if the code's declaration and the table drift apart.
- The same trigger appends the move to `status_transitions` (append-only), in the same
  statement, so the log can't miss a change or keep one that rolled back. Each row has the
  failure reason when there is one, and `context`: the `X-Request-Id` or job run that made
  the change, which every transaction sets as `app.context`.
- Services still guard their updates (`WHERE status IN (...)`) so a race loses quietly;
  the trigger is the backstop that turns a lifecycle bug into an error instead of a
  record that went backwards. It found one on day one: a refund's submit could overwrite
  `processed` with `processing` when Paystack's webhook won the race.
- `GET /v1/{orders,refunds,withdrawals}/:id/history` returns the log for the tenant's
  operators, with the cause; `GET /v1/me/withdrawals/:id/history` returns a vendor's own
  withdrawal steps, without it.

## 20. Row-level security

Every query filters by `tenant_id`, and since [`migrations/006_row_level_security.sql`](../migrations/006_row_level_security.sql)
Postgres enforces it as well, so one forgotten `AND tenant_id = $1` can't leak or change
another tenant's rows.

- **Two roles on one connection.** Work done for one tenant runs as the NOLOGIN role
  `ledger_tenant`: `Database.tx(fn, { tenantId })` (or `db.tenant(id)` for single queries)
  opens the transaction with `SET LOCAL ROLE ledger_tenant` and sets `app.tenant_id`, in the
  same round trip as `BEGIN`. Policies on every tenant table (directly by `tenant_id`;
  postings and balances through their account; device tokens through their user) confine
  that role to the tenant's rows, for reads and for writes (`WITH CHECK`). `SET LOCAL`
  ends with the transaction, so it is safe behind PgBouncer/Neon in transaction mode.
- **What runs scoped:** the vendor portal (`/v1/me/*`), the marketplace API's reads and
  writes (orders, refunds, withdrawals, vendors, FX, the ledger API), the ops attention list.
- **What doesn't, by design:** background jobs and webhook handling (they find work across
  tenants, e.g. an order by its Paystack reference), sign-in (finds the user by email before
  the tenant is known), device registration (a phone's token moves between accounts),
  migrations. These run as the owner role, which RLS doesn't restrict (`ENABLE`, not `FORCE`).
- **Fails closed:** in the tenant role, an unset `app.tenant_id` is an error rather than
  "every tenant", and tables it has no grant on (webhook_events, refresh_tokens…) can't be
  read at all. `test/rls.spec.ts` fails if a table with a `tenant_id` lacks a policy.
- **Cost:** a scoped single query takes three round trips (BEGIN batch, query, COMMIT)
  instead of one; the portal's pages run a few queries each, so that's a few milliseconds
  in-region. Policies through a parent (postings → accounts) are semi-joins on primary keys.
- One code change it forced: an account and its balance row used to be created in one
  statement (a CTE); a policy can't see rows its own statement inserted, so they are two.

## 21. Audit trail and maker-checker

[`migrations/007_audit_approvals.sql`](../migrations/007_audit_approvals.sql),
[`src/audit/audit.service.ts`](../src/audit/audit.service.ts),
[`src/marketplace/approvals.service.ts`](../src/marketplace/approvals.service.ts).

**Audit trail.** Sensitive actions write an `audit_events` row in the same transaction as
the action itself, so neither commits without the other: vendor and user creation (who got
which role, where a vendor's money goes), withdrawal requests, manual journals through the
ledger API, and every step of an approval. Each row records the actor (`user:<id>`,
`service` for the tenant's API key, or `system`), the target, details, and the request id.

The log is append-only (a trigger refuses UPDATE, DELETE and TRUNCATE) and hash-chained
per tenant: a trigger numbers each event (`seq`) and sets
`hash = sha256(prev_hash ‖ payload)`, holding a per-tenant advisory lock so two
transactions can't both extend the chain from the same event. The payload is canonical
(jsonb's sorted-key text, times in UTC), so the hash doesn't depend on session settings.

What the chain adds over append-only: someone who can bypass the trigger (a superuser, a
restored backup) and edits or deletes an event breaks every hash after it. The
reconciliation check `audit_chain` recomputes the chain in one query (window functions:
the link to the previous row, the row's own hash, gaps in `seq`), so the scheduled
reconciliation alerts on tampering. Rewriting the entire chain consistently is still
possible for someone with full access; recording `GET /v1/ops/audit/head` somewhere
else (a ticket, an email, an external log) closes that.

**Maker-checker.** A manual change to a vendor's balance (a goodwill credit, a correction)
is a request, not an action: an ops user asks (`POST /v1/ops/adjustments`, with a memo), and
a different ops or admin user approves (`POST /v1/ops/approvals/:id/approve`). Only the
approval moves money, posting a `manual_adjustment` journal against `system:adjustments`
in the same transaction as the status change and its audit event. Requests expire after
24 hours (checked on approval and by a job). The rules live in Postgres as well: the
`four_eyes` constraint refuses an approval by the requester, and the request's lifecycle is
one of the state machines (§19). A debit the vendor can't cover fails on approval
(insufficient funds) and leaves the request pending.

## 22. Closing the books

[`migrations/008_closed_periods.sql`](../migrations/008_closed_periods.sql),
[`src/ledger/books.service.ts`](../src/ledger/books.service.ts).

A tenant's staff close the books through a month end (`POST /v1/ops/books/close`), the
"lock date" model accounting systems use:

- **No back-dating into a closed period.** A trigger on `journal_entries` refuses any entry
  whose accounting date (`effective_at`, as a UTC day) is on or before
  `tenants.books_closed_through` (`409 period_closed`). A correction goes in the open
  period, dated when it's made, so a reported month never changes underneath its report.
- **Forwards only.** A second trigger refuses moving the date back; there is no reopen.
- **Snapshots.** Closing records every account's balance and posting count at the close
  date (`balance_snapshots`, append-only). `GET /v1/accounts/:id/balance?asOf=` starts from
  the nearest snapshot and adds postings since, instead of summing from the first posting.
  The reconciliation check `closed_periods` recomputes each snapshot from the postings, so
  a closed period that changed anyway (someone bypassing the triggers) is reported.
- **No posting slips in under a close.** Every journal insert takes a shared advisory lock
  on the tenant's books; a close takes it exclusively before it snapshots. The close waits
  for journals in flight, and new journals wait for the close. Shared advisory locks don't
  block each other and write nothing to the tenant row, so normal posting isn't slowed.
- Closing is audited (`books.closed`). The demo tenant can't close (`sandbox_signups`):
  sandbox stores are created with months of back-dated history.

## 23. Payment provider interface and the webhook inbox

[`src/payments/provider.ts`](../src/payments/provider.ts),
[`src/payments/paystack.ts`](../src/payments/paystack.ts),
[`src/webhooks/webhooks.service.ts`](../src/webhooks/webhooks.service.ts),
[`migrations/009_webhook_inbox.sql`](../migrations/009_webhook_inbox.sql).

**One interface, in our terms.** `PaymentProvider` is what the marketplace needs from a
payment provider: charges, transfers, refunds and webhook parsing. Statuses come back
normalised (`succeeded`, `failed`, `reversed`, `processed`, or `pending` for anything
else), so the services never compare a provider's own words. The Paystack adapter owns the
translation, and maps statuses it doesn't recognise to `pending`, which means "ask again
later", never a guess. The fake stores Paystack's raw words and translates them with the
adapter's functions, so the tests exercise the translation. The bank-name check,
settlement reconciliation and chargebacks will add methods here, not new clients.

**Webhooks are parsed by the adapter.** `POST /webhooks/:provider` hands the raw body to
the adapter, which checks the signature and returns a `ProviderEvent`: a dedupe key and
what it's about (a charge, transfer or refund, and its reference), or nothing for events
we ignore. The inbox stores that, so the worker dispatches on our own subject kinds, not
Paystack's event names. Adding a provider means an adapter and a route parameter, not
changes to the worker.

**Dead letters.** Failures back off exponentially (2^attempts seconds, capped at an hour).
After 12 attempts the event is marked dead, which the worker skips. At the same time:

- an alert fires (`webhook_dead_letter`),
- a reconciliation exception opens, and the `webhook_inbox` check fails until it's dealt
  with,
- the event records the tenant its order, withdrawal or refund belongs to.

Staff see their own marketplace's events (`GET /v1/ops/webhooks?state=dead`, through
row-level security) and replay one once the cause is fixed
(`POST /v1/ops/webhooks/:id/replay`). Replay is safe because every handler re-verifies
with the provider and is idempotent; it's audited (`webhook.replayed`) and resolves the
exception. Events whose subject doesn't exist (an unknown reference) have no tenant: only
the alert and the platform's own logs see those.

**Still Paystack-shaped, deliberately.** Column names such as `orders.paystack_reference`
and the `system:paystack:*` accounts stay: they're facts about where the money is. A second
provider would add a `provider` column to orders and withdrawals and one balance account
per provider; the services wouldn't change.

## 24. Payout bank accounts: checked with the bank, held after a change

[`migrations/010_payout_accounts.sql`](../migrations/010_payout_accounts.sql),
[`src/marketplace/payout-accounts.service.ts`](../src/marketplace/payout-accounts.service.ts).

A vendor's payout destination used to be one opaque Paystack recipient code, never checked
against a bank. Two things go wrong with that in practice: a mistyped account number sends
money to a stranger, and whoever takes over a vendor's login can redirect the next payout.

- **Checked with the bank.** `POST /v1/banks/resolve` asks the bank (Paystack's account
  resolution) who holds the account, and the vendor sees that name. Saving
  (`PUT /v1/me/payout-account`) asks again and refuses unless the bank's answer still
  matches the name the person confirmed (`409 account_name_mismatch`; case, spacing and
  punctuation don't count). Lookups are limited to 20 an hour per person: they reveal who
  banks where.
- **A hold after a change.** The first account is usable at once. Replacing it makes
  withdrawals wait the marketplace's `bank_change_hold_seconds` (24 hours by default;
  `409 payout_account_on_hold`), notifies every login of the vendor (feed and push, through
  the outbox), and is audited with the old and new accounts. A stolen login can still make
  the change; the real vendor hears about it while there's time to stop it. Saving the
  account already in use changes nothing and restarts no hold.
- **History, not edits.** Payout accounts are replaced, never updated or deleted (triggers),
  so where a vendor's money was sent on any date is on record, and each withdrawal records
  the account it went to.
- **The database checks too.** A trigger on `withdrawals` refuses one that isn't to the
  vendor's active account, or is inside its hold. Bank changes lock the vendor row
  (`FOR NO KEY UPDATE`, so new orders aren't blocked) and withdrawals hold the active account
  `FOR SHARE`, so a change and a withdrawal can't interleave.
- **Legacy.** Recipient codes from before (and ones a marketplace passes when creating a
  vendor through the API) are kept as `legacy` accounts and work as before. Verified accounts
  are naira (NUBAN) only, as Paystack's resolution is.

Changing the account also needs a fresh code from the person's authenticator app (§25).

## 25. Step-up authentication: a fresh code before money changes direction

[`migrations/011_step_up.sql`](../migrations/011_step_up.sql),
[`src/auth/step-up.service.ts`](../src/auth/step-up.service.ts),
[`src/auth/totp.ts`](../src/auth/totp.ts).

A session proves someone signed in once; it doesn't prove they're still the one asking.
Sessions leak: a refresh token copied off a phone, a laptop left unlocked. So the actions that
change where money goes ask for a second, fresh proof.

- **What counts as proof.** A 6-digit code from an authenticator app (TOTP, RFC 6238: HMAC-SHA1,
  30-second steps, one step of clock drift either way), or one of 10 single-use recovery codes.
  TOTP is implemented here in ~40 lines and checked against the RFC's test vectors, rather than
  pulled in as a dependency. It works the same on web, mobile and the bare API, with no email or
  SMS provider (SMS codes can be stolen with a SIM swap anyway).
- **Grants, not flags.** A correct code is exchanged (`POST /v1/security/step-up`) for a random
  token, stored as a SHA-256, that is valid for **one purpose** (`payout_account`,
  `manage_security`), for **5 minutes**, **once**. The client sends it as `X-Step-Up-Token`. A
  "stepped up until 10:45" flag on the session would let one code authorise anything for a while;
  a grant authorises the one change the person is looking at.
- **Spent with the change.** Routes marked `@RequireStepUp(purpose)` have the guard check the
  token (read-only) before the handler runs, so no bank lookup happens without one. The handler
  then spends it *inside the transaction that makes the change*: if saving fails and rolls back
  (the bank now gives a different name, say), the grant is unspent and the person can retry
  without a new code. If two requests race with one token, exactly one `UPDATE … WHERE used_at IS
  NULL` wins.
- **Each code works once.** The authenticator row records the newest time step accepted; a code
  from that step or an earlier one is refused, so a code read over someone's shoulder is already
  spent. Five wrong codes per 15 minutes per person (shared across set-up, step-up and recovery
  codes) make guessing a 6-digit code take years.
- **Setting up needs a recent sign-in.** Access tokens carry `auth_time` (OIDC's claim): when this
  sign-in was proved with a password or Google, kept unchanged through refreshes
  (`refresh_tokens.authenticated_at`). Adding an authenticator needs one from the last
  10 minutes, so a copied refresh token can't enrol the thief's phone. Replacing an
  authenticator means removing it first, which needs a code from it. What this can't stop: someone
  with the password, on an account that has no authenticator yet, can set one up. They're stopped
  later by the bank-change hold and the notice every login of the vendor gets (§24), and the
  person is told about every authenticator added or removed and every recovery code used.
- **Secrets at rest.** The TOTP secret has to be readable to check codes, so it can't be hashed.
  It's sealed with AES-256-GCM under a key derived (HKDF) from `MFA_ENCRYPTION_KEY` (falling back to
  `JWT_SECRET`), with the user's id as associated data: a sealed secret copied into another user's
  row won't open. A version byte leaves room to rotate the key. Recovery codes have 50 bits of
  randomness, so a plain SHA-256 is enough.
- **403, not 401.** `step_up_required` and `step_up_enrolment_required` are 403s: the session is
  fine. Clients treat a 401 as "signed out" and would throw the person back to the sign-in page.
- **Who is asked.** People (vendors and staff). The marketplace's backend, calling with its API
  key, isn't: there's no person to ask, and the marketplace authenticates its own users. Automatic
  payouts (Phase 4) will take a `payout_account`-style grant when they're switched on.
- **Not done: passkeys.** WebAuthn would be stronger (phishing-resistant) and is the natural next
  factor; it needs the site's domain as the relying party, plus associated domains for the app.

## 26. Verification levels and withdrawal limits

[`migrations/012_kyc_tiers.sql`](../migrations/012_kyc_tiers.sql),
[`src/marketplace/kyc.service.ts`](../src/marketplace/kyc.service.ts),
[`src/payments/identity.ts`](../src/payments/identity.ts).

How much money can leave depends on how well the marketplace knows who's taking it.

| Level | Means | Withdrawals (default, naira) |
|---|---|---|
| 0 | Signed up | None. Sales still land in the balance. |
| 1 | Identity verified: BVN matches the checked payout account's name | ₦500,000 each, ₦1m in any 24 hours, ₦5m in any 30 days |
| 2 | Business verified: CAC registration checked by staff | Twenty times level 1 |

Every currency has limits; a marketplace can set its own per level and currency
(`PUT /v1/kyc/limits`), never with level 2 below level 1.

- **One definition, checked twice.** `withdrawal_allowance()` in SQL returns a vendor's level, its
  limits and what they've taken in the last 24 hours and 30 days. The service reads it to refuse
  with a useful message (`422 withdrawal_limit_exceeded`, with which limit and what's left); a
  `BEFORE INSERT` trigger on `withdrawals` reads it again and refuses anything over, so a code
  path that forgets to ask still can't go over (the same pattern as the bank-change hold, §24).
- **Races.** Two withdrawals that each fit but together don't: both lock the vendor row
  (`FOR NO KEY UPDATE`, so new orders aren't blocked) before reading what's used, so the second
  sees the first. Locked before the payout account, in the same order a bank change takes them.
  The windows have no upper bound on `created_at`: a withdrawal whose transaction began later but
  committed first still counts. A test fires two at once against a limit that fits one.
- **Rolling windows, not calendar days.** "₦1m a day" as a calendar day lets someone take ₦2m
  across midnight. Failed and reversed withdrawals gave the money back, so they don't count.
- **Level 1 is self-serve.** The vendor enters a BVN; the identity provider says whose it is;
  the first and last names must appear in the bank's name for the vendor's *checked* payout
  account (order and middle names don't matter). So the BVN check rides on the bank check: a
  stolen BVN only helps with a bank account in the same name. Three tries a day (each is a paid
  lookup that reveals whose BVN a number is). Only the last four digits are stored, with the
  outcome, the name each side gave and the provider's reference.
- **Level 2, and any downgrade, take two people.** Staff ask (`POST /v1/ops/kyc-changes`) and
  another staff member approves, through the same maker-checker as balance adjustments (§21).
  The marketplace's backend can set a level outright (`PUT /v1/vendors/:id/kyc`) or create a
  vendor at a level, for marketplaces that run their own checks; it answers for that, and it's
  audited. Every change notifies the vendor.
- **Existing vendors started at level 1**, so nothing that worked stopped working; new vendors
  start at 0.
- **No real identity provider yet.** BVN lookups go through a verification company (Smile ID,
  Dojah, Prembly) under a data-processing agreement. The demo uses a fake one; live mode has
  none, and identity checks answer `503 identity_checks_unavailable` rather than pretend.

## 27. VAT on the commission

[`migrations/013_vat.sql`](../migrations/013_vat.sql),
[`src/common/money.ts`](../src/common/money.ts) (`settlementSplit`, `splitPlatformPart`).

The commission is a service the marketplace sells to the vendor, so VAT (7.5% in Nigeria) is
charged on it, on top. A ₦10,000 sale at 10%:

| | |
|---|---|
| Buyer pays | ₦10,000 |
| Commission (marketplace revenue) | ₦1,000 |
| VAT on the commission (owed to the tax authority) | ₦75 |
| Vendor's share | ₦8,925 |

The Paystack fee (₦150) is still the marketplace's cost, not the vendor's.

- **A liability, not revenue.** Settlement posts three credits: `vendor:…:pending`,
  `system:commission_revenue` and `system:vat_payable`. The VAT sits in the liability account until
  it's remitted; revenue reports never include it.
- **The rate is frozen on the order** (`orders.vat_bps`, like `commission_bps`), so a rate change
  never rewrites a past sale. Orders placed before VAT existed carry 0. Rounding: VAT is
  floor(commission × rate); the vendor gets the remainder, so the three parts always add up to the
  sale. At absurd rates VAT is capped so the vendor's share can't go below zero (found by the
  property test).
- **Refunds give VAT back.** A refund inside the window is split as before (§8): pro rata
  between the vendor and the marketplace, where the marketplace's side is now commission + VAT.
  That side is then split again between the two, cumulatively: VAT refunded so far is topped up to
  floor(marketplace refunded × VAT ÷ (commission + VAT)). However a sale is refunded in slices, a
  full refund returns the commission and the VAT exactly. A property test slices random amounts at
  random rates and checks this.
- **A refund records its VAT part** (`refunds.vat_part`), so if the bank refund fails, the hold gets
  exactly that back (the ledger reversal already undoes the posting).
- **Database checks** hold the split: `vendor_amount + commission_amount + vat_amount =
  settled_amount`, VAT refunded never exceeds VAT charged or the marketplace's refunded part.
- **Reconciled.** A new check, `vat_payable`, compares the account with Σ(VAT charged − VAT refunded)
  over payout holds. Once remittance exists it subtracts what was paid.
- **Shown everywhere money is.** Vendors see each sale itemised (sale, commission, VAT, net) in
  activity and payouts, VAT per month in earnings, and the rate on their profile. Ops get
  `GET /v1/ops/fees`: sales, refunds, commission, VAT collected and Paystack fees by month, the
  ledger figures by journal date, with net revenue = commission − Paystack fees.
- **Not built:** remitting VAT (a monthly journal from `vat_payable` to the bank when paid), VAT
  invoices to vendors, and Withholding Tax.

## 28. Statements and exports

[`src/marketplace/statements.service.ts`](../src/marketplace/statements.service.ts),
web: [`/statements`](../web/src/app/(app)/statements/page.tsx),
[`/statements/[month]`](../web/src/app/(app)/statements/[month]/page.tsx),
[`/statements/export`](../web/src/app/(app)/statements/export/route.ts).

- **From the ledger, so it adds up.** The opening balance is the sum of the vendor's postings
  dated before the period; each line is one journal's effect on the vendor's wallets; the closing
  balance is opening plus lines. A test checks that it equals the live balance, and that a later
  period opens where the earlier one closed. Sales are itemised from their payout hold (sale,
  commission, VAT, share).
- **Lagos time.** A vendor's "November" is November in Lagos (UTC+1, no daylight saving): the
  bounds are computed in Postgres with `AT TIME ZONE 'Africa/Lagos'`, and CSV dates are Lagos time.
- **Monthly statement:** `GET /v1/me/statements/:month` (and `/v1/vendors/:id/statements/:month`
  for the marketplace). The web page is styled for printing; the browser's "Save as PDF" makes the
  PDF, so there's no PDF library on the server.
- **CSV for any dates** up to a year apart: `GET /v1/me/exports/transactions?from&to`. Amounts are
  in major units so a spreadsheet adds them up; opening and closing balance rows bracket the lines.
  Text cells that a spreadsheet would run as a formula (`=`, `+`, `-`, `@`) are prefixed with `'`.
  The web app's route handler streams the file through as the vendor, so the token never reaches
  the browser and the form works without JavaScript.
- **Bounded.** More than 10,000 lines answers `422 statement_too_large` (choose a shorter period)
  rather than building an unbounded file in memory. Streaming with a cursor is the next step if
  vendors outgrow that.

## 29. Automatic payouts

[`migrations/014_auto_payouts.sql`](../migrations/014_auto_payouts.sql),
[`src/marketplace/auto-payouts.service.ts`](../src/marketplace/auto-payouts.service.ts).

A vendor can have their balance sent to the bank on a schedule instead of withdrawing by hand:
daily or weekly (on a chosen weekday), at 09:00 Lagos time, if at least a minimum is available.

- **Switching on is a change to where money goes,** so it takes a step-up token for its own
  purpose, `auto_payout` (§25), plus level 1 and a payout account. Switching off needs nothing: it
  only stops money moving. Every change is audited and notified to all the vendor's logins.
- **The same path as a manual withdrawal.** The job calls `WithdrawalsService.create` as
  `system:auto_payout`: the bank-change hold (§24), the limits and their trigger (§26), the
  balance check and the provider path all apply unchanged. The amount is the available balance
  capped by what the level allows in one withdrawal right now.
- **Exactly once a day.** A `payout_runs` row, unique on (vendor, Lagos day), is the claim; it's
  inserted in its own transaction, then the withdrawal is made outside it (it calls the provider).
  The withdrawal's idempotency key is `auto:<vendor>:<day>`, so a run interrupted between claim and
  payment (a crash, a deploy) is picked up after 10 minutes and finds the withdrawal it already
  made instead of paying twice. A test plays this out.
- **Skips are recorded with a reason** (`below_minimum`, `payout_account_on_hold`,
  `kyc_required`, ...). The vendor hears about the ones they can act on; a quiet day doesn't send
  a notification.
- **Changes apply from the next 09:00.** A schedule counts for a day only if it was set before that
  day's 09:00, so turning payouts on at 14:00 doesn't send money at 14:01. A run the job didn't get
  to on its day (the free-tier server asleep all day) is not made up the next day.
- **The clock is the database's,** in Lagos time, as for payout releases: no server's clock decides
  when money moves. Tests pass a time to the job instead of waiting for 09:00.


## 30. Chargebacks

[`migrations/015_disputes_settlements.sql`](../migrations/015_disputes_settlements.sql),
[`src/marketplace/disputes.service.ts`](../src/marketplace/disputes.service.ts).

A buyer's bank can reverse a card payment weeks after the sale. Paystack reports it as a dispute
(`charge.dispute.create`, then `charge.dispute.resolve`); the bank decides, and the merchant can
accept or answer with evidence before a due date.

- **The money is set aside when the dispute opens,** in an account of its own (`dispute:<id>`),
  so it can't be withdrawn while the bank looks into it. Waiting for the outcome would be
  simpler, but by then the vendor may have withdrawn the money and the loss would almost always
  become a debt.
- **Where it comes from follows the sale's stage:**
  - not yet fulfilled: out of the order's escrow;
  - settled, refund window open: split exactly as a refund of that amount would be (§27), from
    the vendor's pending share and from the marketplace's commission and the VAT on it;
  - already paid out: the vendor's part comes from their available balance, and whatever that
    can't cover is booked as a debt, `vendor:<id>:receivable` (an asset: money owed to the
    marketplace).
- **Who pays when it's lost:** the vendor, as for a refund. The marketplace loses its commission
  and the VAT on that sale too. A vendor's debt is repaid first from their next released sales
  (the payout release posts part to the receivable), and from a dispute that's won.
- **Won:** everything goes back where it came from. The order can't be fulfilled, nor its payout
  hold released, while a dispute is open, so escrow and the pending share are restored exactly
  (by reversing the hold journal). Money taken after payout goes back to the available balance,
  after paying off whatever the vendor still owes. **Lost:** the money leaves the marketplace's
  Paystack balance for the buyer.
- **No double refund.** An order can't be refunded while a dispute on it is open, and what a
  dispute took (`orders.disputed_amount`) can't be refunded afterwards.
- **Answering:** the vendor gives their side (buyer, what was delivered, where, when) in the app;
  staff accept or contest through `POST /v1/ops/disputes/:id/respond`. Contesting without
  evidence is refused. The provider is called outside any transaction and the answer recorded
  after; both steps are audited. Accepting closes the dispute as lost at once.
- **Webhooks are hints,** as everywhere (§23): the handler fetches the dispute from Paystack, so
  redeliveries and out-of-order events are harmless. A dispute about a charge we have no order for
  goes to a person (a reconciliation exception).
- **Reconciliation:** each open dispute's account holds its amount and each decided one holds
  nothing; escrow is expected to hold `amount − refunded − disputed`. The vendor's notifications
  say what was set aside, what it cost them, and what they owe.
- **Not built:** partial outcomes (a bank deciding for part of the amount) and Paystack's
  chargeback fees, which would be another posting to `system:paystack_fees`. The real adapter's
  dispute calls follow Paystack's documentation but haven't run against a live account.

## 31. Three-way settlement reconciliation

[`src/marketplace/settlements.service.ts`](../src/marketplace/settlements.service.ts),
[`src/recon/bank-statement.ts`](../src/recon/bank-statement.ts).

The internal checks (§9) prove the ledger agrees with itself. This proves it agrees with the two
outside records of the same money: what Paystack says it paid out, and what the bank says arrived.

```
ledger ◀── each line ──▶ Paystack settlement ◀── amount and date ──▶ bank deposit
```

- **Settlements come from the provider.** A job (hourly, and `POST /v1/ops/settlements/sync`)
  lists the last two weeks of settlements and records each new one with its lines: the charges it
  paid, less fees, and the refunds and lost chargebacks it took back. Recording one moves its
  amount from `system:paystack_balance` to `system:settlements_in_transit`; what the provider paid
  out is a fact, whatever we think of its lines.
- **Ledger against Paystack, line by line.** Each charge must be one the ledger captured, for the
  same amount, currency and fee; each refund one we processed; each chargeback one we lost, for
  what we set aside. A line can be `matched`, `unknown` (we have no such thing), `mismatch` or
  `duplicate` (already in an earlier settlement). The lines must also add up to what was paid.
  Every break is a reconciliation exception for a person. The other direction is checked too: a
  charge captured two days or more before a later settlement, but in none, is a break.
- **Paystack against the bank.** Staff (or the marketplace's backend, with its API key) upload
  the bank statement as CSV. Banks don't agree on a layout, so the header row is found by its
  column names under any account details, with credit and debit or one signed amount, dates read
  day first, amounts parsed exactly into kobo. Each line has a fingerprint, so overlapping
  statements import each line once. Each settlement in transit is matched to an unclaimed credit
  of the same amount dated on the settlement day or up to three days after, preferring one whose
  narration names the settlement; the match moves the money on to `system:bank`.
- **Missing money is noticed.** A settlement still in transit when an imported statement covers
  its deposit window is `missing`, and a reconciliation check fails. Credits no settlement explains
  are listed for a person.
- **Whose settlement:** in this demo every marketplace shares one Paystack account, so a
  settlement is assigned to the marketplace its lines belong to (the fake settles each one
  separately). A settlement spanning several goes to a person. In production each marketplace
  would have its own Paystack account and keys.
- **The real adapter's limit:** Paystack itemises a settlement's charges but not its deductions,
  so a real settlement with refunds or chargebacks arrives with lines that don't add up and is
  reported as `settlement_total_mismatch` for a person to check against the dashboard.

## 32. Load testing

k6 scripts in [`load/`](../load/) run in Docker (`npm run load -- <script>`) against an API on
the same machine, with the fake Paystack, on a scratch database (each run adds vendors and
orders). Both end by running every reconciliation check: a fast run whose books don't balance
is a failed run.

- **`checkout.js`:** the money path at a steady arrival rate. Each iteration places an order (one
  in ten sent twice with the same `Idempotency-Key`, which must replay the same order), pays it
  through the `charge.success` webhook, waits for the ledger to apply it, and confirms delivery,
  which releases escrow into commission, VAT and the vendor's refund window. The client polls the order with backoff, as a
  checkout page would; the inbox's own lag is read from `webhook_events` (`processed_at −
  received_at`).
- **`withdrawals.js`:** many requests at once withdraw from one vendor's balance, twice as many
  as it can cover, and one in five is sent twice at the same moment with one key. Passing means
  exactly as many withdrawals as the balance covers, every kobo accounted for, one withdrawal
  per key, and books that balance.

**What it found.** Results on one laptop (Ryzen 7 8845HS, 8 cores; Postgres 17 in Docker; one
Node 24 API process running the jobs too; one minute per rate on a fresh database):

| checkouts/s | before: inbox lag p95 | after: inbox lag p95 | after: API p95 (create / fulfil) |
|---|---|---|---|
| 20 | 1.2 s | 1.2 s | 18 ms / 37 ms |
| 40 | 15.5 s, growing; 555 checkouts dropped | 1.3 s | 21 ms / 50 ms |
| 50 | collapsed | every checkout completed (3,001) | 18 ms / 47 ms |
| 75 | | 20 s, growing | 108 ms / 155 ms |

The inbox job took 25 events a tick, one tick a second: a ceiling of 25 webhooks a second per
process, however many were waiting. Above it the backlog grew without end, and every client
waiting on a payment kept polling, which loaded the API further. The jobs now **drain**: a batch
job runs again while its batches come back full, for up to five seconds a run, so a backlog
clears at the speed of the work (`drain()` in `jobs.service.ts`; the outbox relay too). A
process now sustains about 50 checkouts a second; past that, the API and the jobs compete for
one Node event loop and one pool of 20 connections. The next step is the one the jobs were
built for: run them in the worker process (`JOBS_ENABLED=false` on the API) and add workers,
which share the inbox through `FOR UPDATE SKIP LOCKED`.

**With workers.** At first that layout couldn't be tested: the fake Paystack kept its charges in
one process's memory, so a worker couldn't verify a charge the API had created. (The demo had
the same flaw on a smaller scale: each time Render restarted the free-tier API, buyers part-way
through paying were forgotten.) The fake now keeps its state in Postgres, in its own
`fake_paystack` schema created on first use, not by a migration, so a live deployment never has
it (`src/payments/fake-store.ts`; tests keep an in-memory store so parallel test files don't
share accounts). Lookups are single statements; a BEGIN … COMMIT around each one showed up as
inbox lag, because the inbox verifies each charge in turn.

These runs were on a later evening, when the same laptop was slower: the build without the
change, rerun then, managed about 37 checkouts a second in one process, against 50 that morning.
So compare within this table, not with the one above:

| layout | 40/s: inbox lag p95 | 50/s: inbox lag p95 | 50/s: API p95 (create) |
|---|---|---|---|
| one process (API runs the jobs) | 4.1 s, 41 dropped | 11.5 s, 345 dropped | 31 ms |
| API + one worker | 1.6 s, none dropped | 10.4 s, 264 dropped | 33 ms |
| API + two workers | | 5.5 s, 170 dropped | 1.4 s |

Moving the jobs out of the API helps, and two workers share the inbox correctly and halve its
lag, with the books balancing in every run. But on one machine every process shares the same
8 cores with k6 and Postgres, so a second worker takes CPU from the API, whose latency rises. A
laptop can show the layout works and stays correct; how far it scales needs separate machines.

Under every rate, including the ones that fell behind, **every reconciliation check passed**:
overload made payments late, never wrong. (At 100 a second, k6's own connections began to
fail before reaching the API, which logged no errors: the generator's limit, not the server's.)

**Withdrawals racing for one balance:** 80 requests from 50 virtual users at once, 40 slices
available: exactly 40 withdrawals, nothing left over, every duplicate pair one withdrawal, books
balanced. The p95 of 1.5 s is the queue on the balance row lock (ADR 0003): each request holds it
for about 20 ms, so one vendor's withdrawals go through at about 50 a second, one at a time,
while other vendors are unaffected. The Paystack transfer call happens after the commit,
outside the lock, so a slow provider doesn't lengthen the queue.

## 33. Backups and restore drills

A backup that has never been restored is a hope. `scripts/restore-drill.ts` restores one and
checks what came back, timing each step:

- **`npm run drill:local`:** `pg_dump` of the local database (custom format) into a new
  database with `pg_restore`, then dropped. The source's fingerprint (row counts of every table,
  posting count and totals per currency, each tenant's last audit event and its hash) is read in
  the very snapshot `pg_dump` uses (`pg_export_snapshot()` and `pg_dump --snapshot`), so the copy
  must match exactly even while the API keeps writing.
- **`npm run drill:neon`:** Neon's point-in-time restore. A branch of production as it was
  `DRILL_MINUTES` ago (default 10; Neon keeps 6 hours of history on this plan) is created with
  `neonctl`, checked, then deleted. The checks: migrations all known to production; each
  tenant's last audit event in the copy is in production's chain with the same hash (the copy is
  an earlier state of the same books, not a lookalike); nothing in it newer than the restore
  point. `DRILL_DRIVER=ws` connects over a WebSocket where port 5432 is blocked.

Both then run every reconciliation check for every tenant on the copy: books balance, cached
balances equal their postings, version chains and audit chains are unbroken. The script prints
no connection strings, including in errors: a driver's error object carries its pool config,
password included, so only messages are printed.

**Results:**

| drill | data | restored and answering | checks |
|---|---|---|---|
| local, idle | 2,421 postings, 0.4 MiB dump | 0.8 s | fingerprint identical, 17/17 |
| local, during a 20/s checkout run | 16,025 postings, 3.0 MiB dump | 0.8 s | fingerprint identical, 17/17 |
| Neon point in time (production, 10 min back) | 2,315 postings | 11.1 s (branch 9.6 s + compute 1.5 s) | migrations, restore point, 17/17 |

**Recovery objectives.** Neon keeps a write-ahead log, so the recovery point is any second in
the last 6 hours: a bad migration or a wrong `UPDATE` loses nothing that happened before it, and a
restore takes seconds, because a branch is a copy-on-write view, not a copy. That covers mistakes,
not the loss of the provider: a nightly `pg_dump` to storage elsewhere would, and the local drill
is that restore, rehearsed. The free plan limits these numbers: no point in time older than 6
hours, and one region. The demo database is quiet (the restore point check passes trivially, and
it has no audit events yet), so the local drill under load is the one that shows the checks
working on a busy database.
