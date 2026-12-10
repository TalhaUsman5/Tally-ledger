# 0008. Background jobs run in-process, claimed with leases

**Status:** Accepted

## Context
Webhook processing, payout release, stale withdrawal checks, refunds, the outbox
relay and push delivery all run in the background. BullMQ is the common choice
in Node, but it adds Redis as a dependency for correctness and another moving
part to operate.

## Decision
Each job is a short poll inside the API process. Work is claimed in Postgres
with `FOR UPDATE SKIP LOCKED` or a lease column (`locked_until`), so any number
of instances can run the same job without double-processing, and a crashed
worker's claims expire.

## Consequences
- One deployable, and job state commits with the data it changes.
- Polling adds a little latency (1–30 s) and some idle queries.
- At higher volume, move the triggers to BullMQ or a dedicated worker
  deployment; the claim logic stays the same because it lives in SQL.
