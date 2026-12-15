# Tally: an idempotent marketplace ledger

A multi-currency **double-entry ledger** for a marketplace, built with **NestJS, TypeScript and PostgreSQL**: buyer payments held in escrow, a refund window before vendors are paid, partial refunds, chargebacks, vendor withdrawals and FX conversion, integrated with **Paystack**. Vendors use it through a **Next.js dashboard** and an **Expo (React Native) app**, signed in with JWTs and role-based access.

It is built so that **money cannot be created, lost or moved twice**, even under concurrent requests, client retries, duplicate webhooks, provider timeouts and crashes.

```
167 tests · real Postgres & Redis · concurrency, idempotency races, provider failure injection, property-based invariants, auth/RBAC
```

## Try it in five minutes

1. Open the dashboard: **https://tally-ledger-sepia.vercel.app** and tap a demo store (no password needed). The API runs on a free plan that sleeps, so the first load can take up to a minute.
2. Press **Simulate a sale**. That plays the buyer paying and Paystack sending a signed webhook; the sale lands as *pending*, inside the 7-day refund window.
3. Press **Skip 8 days**, then **Withdraw** part of the balance. Follow the withdrawal to the bank, or make the bank reject it and watch the money come back.
4. Open **Profile**: the ring shows the 17 reconciliation checks the ledger passes right now.
5. The API itself is at **https://tally-ledger-api.onrender.com/docs** (OpenAPI).

The demo uses a stand-in for Paystack, so no real money moves. Everything else (ledger, webhooks, jobs, Postgres, Redis) is the real thing.

## Where to look in the code

| If you want to see | Read |
|---|---|
| Rules the database enforces even if the app is wrong | [migrations/001_ledger_core.sql](migrations/001_ledger_core.sql) |
| Posting a balanced journal: lock order, idempotency key, versions | [src/ledger/ledger.service.ts](src/ledger/ledger.service.ts) |
| Webhooks: verify, store, process once, re-check with Paystack | [src/webhooks/webhooks.service.ts](src/webhooks/webhooks.service.ts) |
| A withdrawal that never releases money on a timeout | [src/marketplace/withdrawals.service.ts](src/marketplace/withdrawals.service.ts) |
| Chargebacks clawed back from the vendor | [src/marketplace/disputes.service.ts](src/marketplace/disputes.service.ts) |
| The 17 reconciliation checks | [src/recon/recon.service.ts](src/recon/recon.service.ts) |
| Random concurrent transfers against every invariant | [test/ledger.spec.ts](test/ledger.spec.ts) (property-based) |
| Why it's built this way, and what each choice costs | [docs/DESIGN.md](docs/DESIGN.md), [docs/adr/](docs/adr/) |

## Highlights

- **Double entry, append-only.** Every movement is a balanced journal; corrections are reversals. Wallets are liabilities.
- **Invariants enforced by Postgres**, not just the app: balanced per currency (deferred constraint trigger), immutable postings, currency/account match (composite FK), no overdraft (`CHECK`), gap-free per-account version chain.
- **Idempotency in three layers:** the `Idempotency-Key` HTTP header with response replay; a deterministic key per business event, unique-indexed in the same transaction as the postings; and the Paystack transfer reference.
- **Concurrency:** READ COMMITTED with `SELECT … FOR UPDATE` in a fixed lock order (no deadlocks). Hot system accounts are "lazy" so they don't serialize the platform.
- **Paystack:** HMAC-verified webhooks stored then processed asynchronously; every event re-verified against the API; withdrawal state machine that **never releases funds on a timeout**.
- **Marketplace:** per-order escrow; a 7-day refund window before vendor payouts; pro-rata refund clawback with **no rounding drift**.
- **Multi-currency:** single-currency accounts, per-currency balancing, FX quotes posted through trading accounts, exact `bigint` arithmetic.
- **Reconciliation endpoint** that checks the ledger against itself and against the operational tables, and **three-way settlement reconciliation**: every line of Paystack's settlements against the ledger, and every settlement against the bank statement (CSV upload).
- **Chargebacks:** the disputed amount is set aside the moment the buyer's bank opens a dispute; lost ones are clawed back from the vendor like a refund, with any shortfall owed from their next sales. The vendor adds evidence in the app and staff answer the bank.
- **Auth & RBAC:** 15-minute JWTs plus rotating refresh tokens with reuse detection; roles `vendor`, `ops`, `admin` and `service` (API keys); vendors only ever reach `/v1/me/*`, so there is no vendor id to tamper with.
- **Sign in with Google (OAuth 2.0 / OIDC):** authorization code + PKCE, `state` and `nonce`, ID token verified server-side against Google's keys; links invited users by Google-verified email only, and gives unknown accounts a private sandbox store on the demo.
- **Redis** for login and withdrawal rate limits (fails open, never holds money state).
- **Push notifications** from the transactional outbox: a notification exists only if the money moved; delivery runs outside transactions with leases and Expo receipt checks.
- **Load tested and restore drilled:** k6 runs the checkout path and a withdrawal race and must end with the books balancing; it found the webhook inbox capped at 25 events a second, now fixed (one process sustains ~50 checkouts/s), and the jobs also run in separate workers that share the inbox. Restore drills bring back a `pg_dump` and a Neon point-in-time branch and prove the copy is the same books (11 s to a queryable Neon restore).
- **Shipping:** Dockerfiles (non-root, health checks), a production compose stack with a migration release step, and GitHub Actions CI for API, web, mobile and images.

Full write-up: **[docs/DESIGN.md](docs/DESIGN.md)**. Decisions and their costs: **[docs/adr/](docs/adr/)**.

## Vendor dashboard

A Next.js 16 app in [`web/`](web/) (**Tally**) gives vendors the view of the same ledger: what they can withdraw, what is still in the refund window and when it releases, where each sale went, and every withdrawal's journey to the bank. Mobile-first, with a bottom tab bar on phones and a sidebar on desktop.

| | |
|---|---|
| ![Home](docs/screenshots/desktop-home.png) | ![Earnings](docs/screenshots/desktop-analytics.png) |
| ![Payouts](docs/screenshots/desktop-payouts.png) | ![Mobile](docs/screenshots/mobile-home.png) |

- **Real sign-in, backend-for-frontend.** Vendors sign in with their own account. The tokens sit in httpOnly cookies the page can't read; the Next.js server calls `/v1/me/*` as the vendor and refreshes the token before it expires. The marketplace API key is used only for marketplace actions (the demo checkout) and never reaches the browser.
- **Idempotent forms.** Each withdrawal and conversion form generates one `Idempotency-Key` on first submit and reuses it on retries, so a double click or a flaky network sends money once. The key changes only after the API gives a definite answer.
- **Honest money UI.** Amounts are exact `bigint` minor units formatted with `Intl`, never floats. "Available" and "pending" are never added together. A failed transfer says the money went back to the balance.
- **Charts that explain.** Net earnings by month (hover or focus for values, plus a table view) and a part-to-whole bar showing what went to the vendor, the commission and VAT, and refunds. Each sale is itemised: sale, commission, VAT on it, net.
- **Demo controls** (dev only) play the buyer and Paystack: simulate a sale, skip past the refund window, make the bank accept or reject a transfer.

```bash
npm run dashboard:install
npm run db:seed-demo   # six months of history for three vendors
npm run dashboard      # http://localhost:3001 (with the API running on :3000)
```

Demo sign-ins (created by `db:seed-demo`): `adire-atelier@tally.demo`, `mama-put-kitchen@tally.demo`, `ikeja-gadget-hub@tally.demo`, and staff `ops@tally.demo` and `admin@tally.demo` (two, so one can approve the other's adjustment requests), password `tally-demo-2026`. The sign-in page also has one-tap buttons for the three stores.

## Mobile app

An Expo SDK 58 app in [`mobile/`](mobile/) for vendors: balances, payout countdowns, activity, withdrawals with Face ID / fingerprint confirmation, currency conversion and push notifications. Test it on your own phone with **Expo Go** (free): see [mobile/README.md](mobile/README.md).

| | | |
|---|---|---|
| ![Sign in](docs/screenshots/mobile/sign-in.png) | ![Home](docs/screenshots/mobile/home.png) | ![Payouts](docs/screenshots/mobile/payouts.png) |
| ![Withdraw review](docs/screenshots/mobile/withdraw-review.png) | ![Withdrawal tracking](docs/screenshots/mobile/withdraw-tracking.png) | ![Convert](docs/screenshots/mobile/convert.png) |

- **Tokens in the keychain.** Access and refresh tokens live in SecureStore (iOS Keychain / Android Keystore); all requests share one in-flight refresh.
- **Money moves once on bad networks.** Each withdrawal or conversion keeps its `Idempotency-Key` across retries until the server gives a definite answer, and the error copy tells the vendor a retry can't pay twice.
- **Biometric confirmation** before a withdrawal is sent, when the device has it enrolled.
- **Push and in-app feed** for released payouts, completed or failed withdrawals and refunds; tapping a push opens the right screen.
- **OTA updates** through EAS Update (`runtimeVersion` follows the app version), with a CI workflow that publishes to the preview channel.

## Quick start

Requires Node 22+ (CI uses 24) and Docker.

```bash
npm install
npm run db:up        # Postgres 17 on :5433 (plus ledger_test) and Redis 8 on :6380
npm run db:migrate
npm run db:seed      # demo tenant, API key: sk_dev_marketplace_demo
npm run dev          # http://localhost:3000, API docs at /docs
npm run demo         # in another terminal: narrated end-to-end walkthrough
npm test             # 167 tests against the ledger_test database
```

By default Paystack runs in **fake mode**: a stand-in that keeps its state in Postgres (its own `fake_paystack` schema, so the API and a separate worker share it), plus `/dev/*` endpoints that simulate the buyer paying and transfers or refunds resolving, delivering properly **signed** webhooks through the real verification path. Set `PAYSTACK_MODE=live` and a test-mode `PAYSTACK_SECRET_KEY` to use the real API.

## What the demo shows

```
▸ Buyer places a ₦25,000 order (sent twice with the same Idempotency-Key)
  retry → same order?        true, replayed header: true
▸ Paystack charge succeeds; the webhook arrives 3 times
  deliveries / stored        3 / 1
▸ Buyer confirms delivery → escrow released, vendor share enters the 7-day refund window
  vendor balance             available ₦0.00 · pending ₦22,312.50   (₦2,500 commission + ₦187.50 VAT on it)
▸ Partial refund of ₦5,000 during the window → clawed back pro rata
  refund                     processing: vendor ₦4,462.50 + commission ₦500.00 + VAT ₦37.50
▸ Fast-forward 8 days → payout released
  vendor balance             available ₦17,850.00 · pending ₦0.00
▸ Vendor withdraws ₦10,000 to their bank; Paystack confirms
  vendor balance             available ₦7,850.00 · pending ₦0.00
▸ The buyer’s bank disputes the order (a chargeback) after the vendor was paid
  order                      ₦20,000.00 set aside
  vendor balance             available ₦0.00 · pending ₦0.00 · owes ₦10,000.00
▸ The bank decides for the buyer; the vendor’s next sale pays off what they owe
  vendor balance             available ₦3,387.50 · pending ₦0.00
▸ Paystack settles to the bank; the statement shows it arrived (three-way reconciliation)
  Paystack paid out          ₦14,400.00 = charges ₦40,000.00 − fees ₦600.00 − refunds and chargebacks ₦25,000.00
  ledger vs Paystack         every line agrees
  bank statement             2 lines read, 1 settlement matched to its deposit
▸ Reconciliation
  trial_balance ✓  balance_cache ✓  version_chain ✓  escrow ✓  vendor_pending ✓  withdrawals_clearing ✓  refunds_clearing ✓  vat_payable ✓  disputes ✓
  settlements_in_transit ✓  bank ✓  settlement_deposits ✓  settlement_lines ✓  charges_settled ✓  closed_periods ✓  audit_chain ✓  webhook_inbox ✓
```

## API

All amounts are **integer strings in minor units** (`"2500000"` = ₦25,000.00). Every POST that moves money requires an `Idempotency-Key` header. Auth is `Authorization: Bearer <credential>`: the marketplace's API key (role `service`) or a user's access token from `/v1/auth/login`.

| Method | Path | |
|---|---|---|
| POST | `/v1/vendors` | Create a vendor (optionally with a Paystack recipient code) |
| GET/PUT | `/v1/vendors/:id/payout-account`, `/v1/me/payout-account` | A vendor's payout bank account, checked with the bank; a change starts a 24-hour hold. People also need a step-up token (`X-Step-Up-Token`) |
| GET/POST/DELETE | `/v1/security`, `/v1/security/authenticator`, `/v1/security/authenticator/confirm`, `/v1/security/recovery-codes` | Set up an authenticator app (TOTP) and recovery codes |
| POST | `/v1/security/step-up` | Swap a fresh code for a 5-minute, single-use token for one action |
| GET | `/v1/me/limits`, `/v1/vendors/:id/limits` | Verification level, withdrawal limits and what's left of them |
| POST | `/v1/me/kyc/bvn` | Level 1: verify identity with a BVN that matches the payout account's name |
| PUT | `/v1/vendors/:id/kyc` | The marketplace sets a vendor's level (its own checks) |
| POST | `/v1/ops/kyc-changes` | Staff ask to change a level; another staff member approves |
| GET/PUT | `/v1/kyc/limits` | Withdrawal limits per level and currency (defaults, or the marketplace's own) |
| GET/POST | `/v1/banks`, `/v1/banks/resolve` | Banks, and who holds an account (shown before saving it) |
| GET | `/v1/vendors/:id/balances` | Available and pending per currency |
| POST | `/v1/orders` | Create order and Paystack checkout |
| POST | `/v1/orders/:id/fulfil` | Release escrow into the refund window |
| POST | `/v1/orders/:id/refunds` | Full or partial refund |
| POST | `/v1/vendors/:id/withdrawals` | Pay out to the vendor's bank |
| POST | `/v1/vendors/:id/fx-quotes` · `/fx-conversions` | Quote, then execute a currency conversion |
| POST/GET | `/v1/accounts`, `/v1/journals`, `/v1/accounts/:id/postings` | Generic ledger API and statements |
| GET | `/v1/reconciliation` | Run the reconciliation checks |
| POST | `/webhooks/paystack` | Signature-verified Paystack webhooks |
| POST | `/v1/users` | Create a vendor, ops or admin sign-in (service, admin) |
| POST | `/v1/auth/login` · `/refresh` · `/logout` | Token pair; refresh rotates; logout revokes the sign-in |
| GET/POST | `/v1/me`, `/v1/me/balances`, `/activity`, `/earnings`, `/payouts`, `/withdrawals`, `/fx-quotes`, `/fx-conversions` | The signed-in vendor's own data and money movements (vendor) |
| GET/POST | `/v1/me/notifications`, `/notifications/read`, `/devices` | In-app feed and push device registration (vendor) |
| GET | `/v1/me/statements/:month`, `/v1/vendors/:id/statements/:month` | Monthly statement (Lagos time): opening and closing balances and every movement |
| GET | `/v1/me/exports/transactions`, `/v1/vendors/:id/exports/transactions` | Transactions between two dates as CSV |
| GET/PUT/DELETE | `/v1/me/payout-schedule`, `GET /v1/vendors/:id/payout-schedule` | Automatic payouts: daily or weekly at 09:00 Lagos, above a minimum. Turning on needs a step-up token |
| GET | `/v1/ops/fees` | The marketplace's takings by month: sales, refunds, commission, VAT collected, Paystack fees |
| GET/PUT | `/v1/me/disputes`, `/v1/me/disputes/:id/evidence` | A vendor's chargebacks, and their side of the story for the bank |
| GET/POST | `/v1/ops/disputes`, `/v1/ops/disputes/:id/respond` | Staff: chargebacks, and the answer to the bank (accept, or contest with the vendor's evidence). Audited |
| GET/POST | `/v1/ops/settlements`, `/v1/ops/settlements/:id`, `/v1/ops/settlements/sync` | Paystack settlements checked line by line against the ledger, and whether each reached the bank |
| POST | `/v1/ops/bank-statements` | Upload the bank statement (`text/csv`); its credits are matched to settlements |
| GET | `/v1/ops/reconciliation`, `/v1/ops/vendors`, `/v1/ops/withdrawals/attention` | Operations views (ops, admin) |
| GET | `/health/live`, `/health/ready` | Liveness; readiness checks Postgres and reports Redis |

Interactive OpenAPI docs: `http://localhost:3000/docs`. The same document is committed as
`openapi.json`, and the web and mobile apps compile against types generated from it
(`api-schema.gen.ts`). After changing a response DTO in `src/api/responses.ts`, run
`npm run api:types`; CI fails if the generated files are stale. `npm run lint:arch` checks
module boundaries (`.dependency-cruiser.cjs`).

## Layout

```
migrations/            schema; the ledger invariants live in 001_ledger_core.sql
src/ledger/            posting engine (LedgerService), accounts, chart of accounts
src/idempotency/       HTTP Idempotency-Key interceptor
src/marketplace/       orders/escrow, refunds, payout holds, withdrawals, FX
src/payments/          provider interface; Paystack adapter (HTTP + fake), webhook signatures
src/webhooks/          webhook inbox: ingest, process with backoff, dead letters, replay
src/recon/             reconciliation checks and exceptions
src/jobs/              background jobs (SKIP LOCKED / leases)
src/worker.ts          worker process: runs the jobs apart from the API
src/auth/              JWT + refresh tokens, Google OIDC, scrypt passwords, Redis rate limiter
src/demo/              demo history import, shared by the seed and sandbox stores
src/notifications/     outbox → notifications → Expo push, receipts
test/                  ledger invariants, concurrency, e2e flows, property tests
load/                  k6 load tests (npm run load -- checkout.js)
scripts/restore-drill.ts  restore a backup and prove it (npm run drill:local, drill:neon)
docs/DESIGN.md         design decisions and trade-offs
docs/adr/              architecture decision records
web/                   Next.js vendor dashboard (Tally)
mobile/                Expo vendor app (Tally)
Dockerfile, web/Dockerfile, docker-compose.prod.yml, .github/workflows/
scripts/seed-demo.ts   backdated demo history, posted through the ledger
```

## Testing

`npm test` rebuilds the `ledger_test` database from the migrations, then runs:

- **`test/ledger.spec.ts`:** database-level invariants proven with raw SQL that bypasses the service; 50-way concurrent debits; a 20-way same-key race; opposite-direction transfers with no deadlocks; a property-based concurrent fuzz.
- **`test/marketplace.e2e.spec.ts`:** the full HTTP pipeline: lifecycle, idempotent replay and races, webhook forgery and unverifiable charges, withdrawal timeouts before and after Paystack accepted, rejections, reversals, 20 concurrent withdrawals, refund failure and unknown outcomes, multi-currency, tenancy. Every scenario ends with reconciliation passing.
- **`test/money.spec.ts`:** bigint money maths, a property test that refund splits are drift-free, signature verification.
- **`test/disputes.spec.ts`** and **`test/settlements.spec.ts`:** chargebacks at every stage of a sale (escrow, refund window, after payout with a debt) won and lost; evidence and staff answers; settlements whose lines disagree with the ledger, that never reach the bank, or that leave a charge out; bank statement parsing.
- **`test/auth.e2e.spec.ts`:** login, refresh rotation, reuse detection and the parallel-refresh race, logout, disabled accounts, forged tokens, login and withdrawal rate limits, RBAC per role, vendor isolation, per-user idempotency scoping, notifications and push receipts, health checks.

**Load tests** (k6 in Docker, no install): start the API on a scratch database, then `npm run load -- checkout.js` (`RATE`, `DURATION`) or `npm run load -- withdrawals.js`. **Restore drills:** `npm run drill:local` restores a `pg_dump` of the local database into a new one; `npm run drill:neon` restores production as it was 10 minutes ago to a temporary Neon branch (needs `neonctl auth`; add `DRILL_DRIVER=ws` where port 5432 is blocked). Both check the copy and print how long recovery took. Results and what they found: [docs/DESIGN.md §32–33](docs/DESIGN.md#32-load-testing).

On Windows, run the tests from a shell whose current folder starts with an upper-case drive letter (`C:\…`). If it shows as `c:\…`, Vitest loads itself twice and every file fails with "failed to find the runner".

## Deploying

A free public demo (Vercel + Render + Neon + Upstash) is described in [Deploy for free](#deploy-for-free). The images also run anywhere that runs containers:

```bash
docker build -t ledger-api .          # API: multi-stage, non-root, HEALTHCHECK on /health/live
docker build -t ledger-web web        # dashboard: Next.js standalone server

# The whole stack, production-shaped (migrations run as a release step first):
JWT_SECRET=$(openssl rand -hex 32) LEDGER_API_KEY=sk_dev_marketplace_demo \
  docker compose -f docker-compose.prod.yml up --build
docker compose -f docker-compose.prod.yml --profile demo run --rm seed   # optional demo data
```

Production refuses to start without a 32+ character `JWT_SECRET`, and refuses the fake Paystack (whose `/dev` endpoints mark charges as paid) unless `ALLOW_FAKE_PAYSTACK=true` is set for a demo. Point the load balancer's health check at `/health/ready`.

**Observability.** Every request gets an `X-Request-Id` (the caller's, if it sent a sane one; the web app always does and shows it on unexpected errors as "ref …"), and every log line carries the request id or the job run it was written under. Production logs are JSON lines (`LOG_FORMAT`). Setting the standard `OTEL_*` variables (e.g. `OTEL_EXPORTER_OTLP_ENDPOINT`) turns on OpenTelemetry tracing: incoming requests, Nest handlers, outgoing Paystack calls, every Postgres query (SQL with placeholders, never values) and Redis command, and each background job run; log lines then carry the trace id too. The jobs reconcile every tenant's books every `RECON_INTERVAL_MINUTES` (6 hours by default) and raise an alert when a tenant's books stop agreeing and when they agree again: an error log line with `alert=true`, and a post to `ALERT_WEBHOOK_URL` if set. The worker serves `/health` with each job's last run and last error. CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs the API tests against real Postgres and Redis services, lints and builds the web and mobile apps, and builds both images.

## Deploy for free

Everything below has a free tier (check current limits: they change).

| Part | Host | Region |
|---|---|---|
| Web dashboard (`web/`) | Vercel | `fra1` (set in `web/vercel.json`) |
| API (root `Dockerfile`) | Render, free web service | Frankfurt (`render.yaml`) |
| Postgres | Neon | AWS Europe (Frankfurt) |
| Redis | Upstash | eu-central-1 (Frankfurt) |
| Mobile builds | EAS | n/a |

Keep everything in one region: every dashboard page calls the API, and every API call queries Postgres.

**Free-tier trade-offs.** Render's free API sleeps after 15 minutes without traffic and takes about a minute to wake; its background jobs (payout release, webhooks, push) pause meanwhile and catch up on waking. Free Render has no background workers, so there the jobs run inside the API process (`JOBS_ENABLED=true`, the default); `docker-compose.prod.yml` shows the intended split, a separate `worker` (`node dist/worker.js`) with the API on `JOBS_ENABLED=false`. The [keep-warm workflow](.github/workflows/keep-warm.yml) pings it every 10 minutes, which 750 free hours a month covers for one service. Free services have no pre-deploy step, so the API migrates on boot (`MIGRATE_ON_START`), under an advisory lock.

### 1. Neon (Postgres)

1. Create a project in **AWS Europe Central 1 (Frankfurt)**.
2. Copy two connection strings from *Connect*: the **pooled** one (host contains `-pooler`) for the API, and the **direct** one for migrations. Change `sslmode=require` to `sslmode=verify-full` to skip a driver warning.
3. Optional, for running migrations and seeds from your computer: link the repo with the Neon CLI (`npm i -g neon`, `neon login`, then `neon init --org-id <org> --project-id <project> --no-config --no-agent-setup`). It writes `DATABASE_URL` (pooled) and `DATABASE_URL_UNPOOLED` (direct) to `.env.local`, which is gitignored and read only by the `neon:*` scripts. Check the link with `npm run neon:check`.

### 2. Upstash (Redis)

Create a Redis database in **eu-central-1** and copy its `rediss://default:…@….upstash.io:6379` URL. Note the double **s**: Upstash only accepts TLS, and the `redis-cli` snippet shows `redis://` with a separate `--tls` flag. (The API turns TLS on for `*.upstash.io` hosts either way, but older builds log `read ECONNRESET`.) It only holds rate-limit counters; the API keeps working if it's unreachable.

### 3. Render (API)

1. *New → Blueprint*, pick this repository. Render reads [`render.yaml`](render.yaml).
2. Fill in the prompted values: `DATABASE_URL` (Neon pooled), `MIGRATION_DATABASE_URL` (Neon direct), `REDIS_URL` (Upstash). `JWT_SECRET` and `MFA_ENCRYPTION_KEY` are generated for you. Paste only the URL itself: no variable name, and no quotes (`.env.local` wraps values in quotes; the API strips them, but older builds crash with `ENOTFOUND base`).
3. Deploy. The first boot creates the schema. Check `https://<service>.onrender.com/health/ready` shows `"postgres":true,"redis":true`.

### 4. Demo data (from your computer, once)

Render's first boot creates the schema; `npm run neon:migrate` does the same from your computer. Then pick a secret marketplace API key (24+ characters). Never use the development key `sk_dev_marketplace_demo` for a deployed demo: it's in this public repository.

```bash
export LEDGER_API_KEY="sk_demo_$(openssl rand -hex 16)"   # keep it: Vercel needs it too
npm run db:up             # local Docker Postgres builds the data
npm run neon:seed-fast    # with .env.local from the Neon CLI (see step 1)
```

`neon:seed-fast` builds the demo data in the local Docker Postgres through the normal ledger code (a few minutes), then uploads it to Neon in **one transaction** that replaces the schema: about a megabyte, a few seconds, and a dropped connection rolls it back with Neon unchanged. It refuses to overwrite a database that already has ledger entries.

`npm run neon:seed` runs the same scripts directly against Neon instead. That is one network round trip per query: fine next to the database, but from a home connection far from the region it can take the better part of an hour.

The seed scripts refuse to run against a remote database with the development key.

### 5. Vercel (dashboard)

1. *Add New → Project*, import this repository, set **Root Directory** to `web`.
2. Environment variables: `LEDGER_API_URL=https://<service>.onrender.com`, `LEDGER_API_KEY=<the key from step 4>`, `LEDGER_DEV_TOOLS=true` (shows the demo controls and one-tap demo sign-ins).
3. Deploy, then open the site and sign in with a demo store.

### 5b. Sign in with Google (optional)

1. [Google Cloud Console](https://console.cloud.google.com/) → create a project → *APIs & Services → OAuth consent screen*: External, app name, your email; scopes `openid`, `email`, `profile`. Publish it (basic scopes need no review), or keep it in Testing and add test users.
2. *Credentials → Create credentials → OAuth client ID*, type **Web application**. Authorised redirect URIs: `https://<your-vercel-site>/auth/google/callback` and `http://localhost:3001/auth/google/callback`.
3. Render: set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. Vercel: set `GOOGLE_CLIENT_ID` only (the secret never leaves the API), then redeploy.

Invited users (matching, Google-verified email) are linked to their store. Anyone else gets a private sandbox store with two months of sample sales, because the demo marketplace has `sandbox_signups` on (`npm run db:seed` sets it). See [DESIGN.md §14](docs/DESIGN.md#14-users-auth-and-roles).

### 6. Keep it warm

In GitHub: *Settings → Secrets and variables → Actions → Variables*, add `API_URL=https://<service>.onrender.com`. The workflow then pings every 10 minutes (GitHub may delay scheduled runs, and pauses them after 60 days without commits).

### 7. Mobile (optional)

Point the app at the deployed API, then build an installable Android APK on EAS's free tier. EAS builds run on Expo's servers, which don't see your terminal's environment, so the URL goes in `mobile/eas.json`: add `"env": { "EXPO_PUBLIC_API_URL": "https://<service>.onrender.com" }` to the `preview` profile.

```bash
cd mobile
npx eas-cli login && npx eas-cli init
npx eas-cli build --profile preview --platform android
```

Share the build link with Android testers. On an iPhone, use Expo Go: start the dev server with `EXPO_PUBLIC_API_URL=https://<service>.onrender.com npx expo start`.

**What's public in this demo, on purpose:** the fake Paystack's `/dev` endpoints (they move fake money only) and the demo stores' password (`tally-demo-2026`, shown on the sign-in pages). The marketplace API key and `JWT_SECRET` are secret.

