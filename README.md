# Idempotent Ledger

A multi-currency **double-entry ledger** for a marketplace, built with **NestJS, TypeScript and PostgreSQL**: buyer payments held in escrow, a refund window before vendors are paid, partial refunds, vendor withdrawals and FX conversion, integrated with **Paystack**. Vendors use it through a **Next.js dashboard** and an **Expo (React Native) app**, signed in with JWTs and role-based access.

It is built so that **money cannot be created, lost or moved twice**, even under concurrent requests, client retries, duplicate webhooks, provider timeouts and crashes.

```
59 tests · real Postgres & Redis · concurrency, idempotency races, provider failure injection, property-based invariants, auth/RBAC
```

## Highlights

- **Double entry, append-only.** Every movement is a balanced journal; corrections are reversals. Wallets are liabilities.
- **Invariants enforced by Postgres**, not just the app: balanced per currency (deferred constraint trigger), immutable postings, currency/account match (composite FK), no overdraft (`CHECK`), gap-free per-account version chain.
- **Idempotency in three layers:** the `Idempotency-Key` HTTP header with response replay; a deterministic key per business event, unique-indexed in the same transaction as the postings; and the Paystack transfer reference.
- **Concurrency:** READ COMMITTED with `SELECT … FOR UPDATE` in a fixed lock order (no deadlocks). Hot system accounts are "lazy" so they don't serialize the platform.
- **Paystack:** HMAC-verified webhooks stored then processed asynchronously; every event re-verified against the API; withdrawal state machine that **never releases funds on a timeout**.
- **Marketplace:** per-order escrow; a 7-day refund window before vendor payouts; pro-rata refund clawback with **no rounding drift**.
- **Multi-currency:** single-currency accounts, per-currency balancing, FX quotes posted through trading accounts, exact `bigint` arithmetic.
- **Reconciliation endpoint** that checks the ledger against itself and against the operational tables.
- **Auth & RBAC:** 15-minute JWTs plus rotating refresh tokens with reuse detection; roles `vendor`, `ops`, `admin` and `service` (API keys); vendors only ever reach `/v1/me/*`, so there is no vendor id to tamper with.
- **Redis** for login and withdrawal rate limits (fails open, never holds money state).
- **Push notifications** from the transactional outbox: a notification exists only if the money moved; delivery runs outside transactions with leases and Expo receipt checks.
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
- **Charts that explain.** Net earnings by month (hover or focus for values, plus a table view) and a part-to-whole bar showing what went to the vendor, the commission and refunds.
- **Demo controls** (dev only) play the buyer and Paystack: simulate a sale, skip past the refund window, make the bank accept or reject a transfer.

```bash
npm run dashboard:install
npm run db:seed-demo   # six months of history for three vendors
npm run dashboard      # http://localhost:3001 (with the API running on :3000)
```

Demo sign-ins (created by `db:seed-demo`): `adire-atelier@tally.demo`, `mama-put-kitchen@tally.demo`, `ikeja-gadget-hub@tally.demo` and `ops@tally.demo`, password `tally-demo-2026`. The sign-in page also has one-tap buttons for the three stores.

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
npm test             # 59 tests against the ledger_test database
```

By default Paystack runs in **fake mode**: an in-memory double plus `/dev/*` endpoints that simulate the buyer paying and transfers or refunds resolving, delivering properly **signed** webhooks through the real verification path. Set `PAYSTACK_MODE=live` and a test-mode `PAYSTACK_SECRET_KEY` to use the real API.

## What the demo shows

```
▸ Buyer places a ₦25,000 order (sent twice with the same Idempotency-Key)
  retry → same order?        true, replayed header: true
▸ Paystack charge succeeds; the webhook arrives 3 times
  deliveries / stored        3 / 1
▸ Buyer confirms delivery → escrow released, vendor share enters the 7-day refund window
  vendor balance             available ₦0.00 · pending ₦22,500.00
▸ Partial refund of ₦5,000 during the window → clawed back pro rata
  refund                     processing: vendor ₦4,500.00 + commission ₦500.00
▸ Fast-forward 8 days → payout released
  vendor balance             available ₦18,000.00 · pending ₦0.00
▸ Vendor withdraws ₦10,000 to their bank; Paystack confirms
  vendor balance             available ₦8,000.00 · pending ₦0.00
▸ Reconciliation
  trial_balance ✓  balance_cache ✓  version_chain ✓  escrow ✓  vendor_pending ✓  withdrawals_clearing ✓  refunds_clearing ✓
```

## API

All amounts are **integer strings in minor units** (`"2500000"` = ₦25,000.00). Every POST that moves money requires an `Idempotency-Key` header. Auth is `Authorization: Bearer <credential>`: the marketplace's API key (role `service`) or a user's access token from `/v1/auth/login`.

| Method | Path | |
|---|---|---|
| POST | `/v1/vendors` | Create a vendor (with Paystack recipient code) |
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
| GET | `/v1/ops/reconciliation`, `/v1/ops/vendors`, `/v1/ops/withdrawals/attention` | Operations views (ops, admin) |
| GET | `/health/live`, `/health/ready` | Liveness; readiness checks Postgres and reports Redis |

Interactive OpenAPI docs: `http://localhost:3000/docs`.

## Layout

```
migrations/            schema; the ledger invariants live in 001_ledger_core.sql
src/ledger/            posting engine (LedgerService), accounts, chart of accounts
src/idempotency/       HTTP Idempotency-Key interceptor
src/marketplace/       orders/escrow, refunds, payout holds, withdrawals, FX
src/payments/          Paystack client (HTTP + fake), webhook signatures
src/webhooks/          ingest-then-process webhook pipeline
src/recon/             reconciliation checks and exceptions
src/jobs/              background workers (SKIP LOCKED / leases)
src/auth/              JWT + refresh tokens, scrypt passwords, Redis rate limiter
src/notifications/     outbox → notifications → Expo push, receipts
test/                  ledger invariants, concurrency, e2e flows, property tests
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
- **`test/auth.e2e.spec.ts`:** login, refresh rotation, reuse detection and the parallel-refresh race, logout, disabled accounts, forged tokens, login and withdrawal rate limits, RBAC per role, vendor isolation, per-user idempotency scoping, notifications and push receipts, health checks.

On Windows, run the tests from a shell whose current folder starts with an upper-case drive letter (`C:\…`). If it shows as `c:\…`, Vitest loads itself twice and every file fails with "failed to find the runner".

## Deploying

```bash
docker build -t ledger-api .          # API: multi-stage, non-root, HEALTHCHECK on /health/live
docker build -t ledger-web web        # dashboard: Next.js standalone server

# The whole stack, production-shaped (migrations run as a release step first):
JWT_SECRET=$(openssl rand -hex 32) LEDGER_API_KEY=sk_dev_marketplace_demo \
  docker compose -f docker-compose.prod.yml up --build
docker compose -f docker-compose.prod.yml --profile demo run --rm seed   # optional demo data
```

Production refuses to start without a 32+ character `JWT_SECRET`, and refuses the fake Paystack (whose `/dev` endpoints mark charges as paid) unless `ALLOW_FAKE_PAYSTACK=true` is set for a demo. Point the load balancer's health check at `/health/ready`. CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs the API tests against real Postgres and Redis services, lints and builds the web and mobile apps, and builds both images.
