# 0003. Explicit row locks in a fixed order, not SERIALIZABLE

**Status:** Accepted

## Context
Two withdrawals racing on one balance must not both succeed. SERIALIZABLE
isolation prevents that, but its failures arrive as retryable errors whose rate
depends on load and on unrelated reads, which makes them hard to reason about.

## Decision
Posting runs at READ COMMITTED and takes `SELECT … FOR UPDATE` on every account
it debits or credits, in ascending account-id order, so two transactions can
never wait on each other in opposite orders (no deadlocks). Platform accounts
that every order touches (escrow, fees) are *lazy*: their cached balance is not
locked or updated per posting but derived when needed, so they are not a global
lock.

## Consequences
- The overdraft check reads a locked, current balance: correct by construction.
- Throughput on a single vendor's account is bounded by its lock; fine for one
  vendor, and the lazy mode covers the shared accounts.
- Code that posts must go through the posting service; a hand-written `UPDATE`
  would bypass the lock order.
