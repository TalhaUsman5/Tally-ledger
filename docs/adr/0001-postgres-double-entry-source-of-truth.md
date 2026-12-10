# 0001. PostgreSQL double-entry postings are the source of truth

**Status:** Accepted

## Context
Vendors, ops and auditors need to know, at any moment, how much money is where,
and why. A balance column that the code increments can drift, and once it has
drifted nothing can say what the right number was.

## Decision
Every money movement is a journal entry of signed `BIGINT` postings in minor
units. A deferred constraint trigger rejects any entry whose postings do not sum
to zero **per currency**, and `postings` is append-only (updates and deletes are
refused by trigger). Account balances are cached on `accounts` with a version
number, updated in the same transaction as the postings, and reconciliation
re-derives them from the postings.

## Consequences
- The database, not application code, guarantees that money is neither created nor destroyed; a bug fails a transaction instead of corrupting the books.
- Corrections are new reversing entries, so history is never rewritten.
- Writes cost more than a single `UPDATE`, and hot accounts need care (see 0003).
- Multi-currency needs per-currency FX clearing accounts, because a conversion balances in each currency separately.
