# 0002. Idempotency records live in Postgres and commit with the money

**Status:** Accepted

## Context
Clients retry: double taps, mobile networks dropping responses, Paystack
redelivering webhooks. A retry must return the first result and never move money
twice. Redis is the usual place for idempotency keys, but Redis and Postgres
cannot commit together: a crash between them either loses the key (double
spend) or keeps a key for money that never moved.

## Decision
Three layers, all in Postgres:
1. **HTTP:** `Idempotency-Key` header. The key, a hash of the request body and the
   stored response live in `idempotency_keys`, written in the transaction that
   moves the money. Same key with a different body is a 422; a concurrent
   duplicate gets 409 `request_in_progress`. Keys are scoped per caller
   (per tenant, and per user for user tokens) so callers cannot collide.
2. **Ledger:** each journal entry has a unique `(tenant, idempotency_key)`.
3. **Provider:** Paystack references are unique, and webhook events are stored by
   event id before processing.

Answers that mean "try again later" (429, 5xx) are never stored as a key's result.

## Consequences
- Exactly-once effects without distributed transactions.
- Every money endpoint must be written to run inside one transaction.
- The idempotency table grows; old keys need a retention job (not built here).
