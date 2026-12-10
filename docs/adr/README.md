# Architecture decision records

Short records of the decisions that shape this system: the context, what was
decided, and what it costs. New decisions get the next number; a reversed
decision is marked *Superseded* and links to its replacement, never edited away.

| # | Decision | Status |
|---|---|---|
| [0001](0001-postgres-double-entry-source-of-truth.md) | PostgreSQL double-entry postings are the source of truth | Accepted |
| [0002](0002-idempotency-in-the-same-transaction.md) | Idempotency records live in Postgres and commit with the money | Accepted |
| [0003](0003-explicit-row-locks-over-serializable.md) | Explicit row locks in a fixed order, not SERIALIZABLE | Accepted |
| [0004](0004-escrow-with-delayed-payouts.md) | Escrow per order, payouts released after the refund window | Accepted |
| [0005](0005-jwt-access-rotating-refresh-tokens.md) | Short JWTs and rotating refresh tokens; web uses a backend-for-frontend | Accepted |
| [0006](0006-redis-for-rate-limits-only.md) | Redis holds rate-limit counters only, and fails open | Accepted |
| [0007](0007-outbox-driven-notifications.md) | Notifications come from the transactional outbox | Accepted |
| [0008](0008-in-process-jobs-with-leases.md) | Background jobs run in-process, claimed with leases | Accepted |
