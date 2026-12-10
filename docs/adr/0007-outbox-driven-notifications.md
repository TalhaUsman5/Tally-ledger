# 0007. Notifications come from the transactional outbox

**Status:** Accepted

## Context
Vendors want to hear when a sale settles, a payout releases or a withdrawal
lands. Sending a push from inside the money transaction is wrong twice: a
network call holds locks, and a rollback after sending tells the vendor about
money that never moved.

## Decision
Every journal entry writes an `outbox` row in its own transaction. A relay
turns outbox rows into `notifications` rows (unique on outbox id and user, so
a relay retry cannot duplicate them) in one transaction. A separate job sends
pending notifications to Expo's push service outside any transaction, claims
them with leases so several instances can run it, and later checks Expo's
receipts, disabling device tokens Expo reports as unregistered.

## Consequences
- A notification exists if and only if the money moved; the in-app feed is
  complete even when push delivery fails.
- Delivery is at-least-once at the push layer (a crash after sending, before
  recording, can resend); the copy is written so a duplicate is harmless.
- The same outbox could feed webhooks to marketplaces or a data warehouse.
