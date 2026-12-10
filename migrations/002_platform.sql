-- =============================================================================
-- Platform tables around the ledger: idempotency, outbox, webhooks,
-- marketplace (vendors, orders, escrow, payout holds, refunds, withdrawals),
-- FX quotes, and reconciliation exceptions.
--
-- These rows are operational state and may be updated; money only ever moves
-- through journal entries, in the same transaction as the state change.
-- =============================================================================

-- HTTP-level idempotency: stores the response so a retry gets the same answer.
CREATE TABLE idempotency_requests (
  tenant_id     uuid        NOT NULL REFERENCES tenants(id),
  key           text        NOT NULL CHECK (length(key) BETWEEN 1 AND 255),
  request_hash  bytea       NOT NULL,
  status        text        NOT NULL CHECK (status IN ('in_progress', 'completed')),
  response_code integer,
  response_body jsonb,
  locked_until  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz,
  PRIMARY KEY (tenant_id, key)
);

-- Transactional outbox: written in the same transaction as the ledger change.
CREATE TABLE outbox (
  id           bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    uuid        NOT NULL REFERENCES tenants(id),
  topic        text        NOT NULL,
  payload      jsonb       NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);
CREATE INDEX outbox_unpublished_idx ON outbox (id) WHERE published_at IS NULL;

-- Raw inbound webhooks: stored first, processed asynchronously.
CREATE TABLE webhook_events (
  id           bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider     text        NOT NULL,
  dedupe_key   text        NOT NULL,
  event_type   text        NOT NULL,
  payload      jsonb       NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  attempts     integer     NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_error   text,
  UNIQUE (provider, dedupe_key)
);
CREATE INDEX webhook_events_pending_idx ON webhook_events (id) WHERE processed_at IS NULL;

CREATE TABLE vendors (
  id                      uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               uuid        NOT NULL REFERENCES tenants(id),
  name                    text        NOT NULL,
  paystack_recipient_code text,                 -- Paystack transfer recipient (RCP_...)
  created_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX vendors_tenant_idx ON vendors (tenant_id);

CREATE TABLE orders (
  id                 uuid        PRIMARY KEY,
  tenant_id          uuid        NOT NULL REFERENCES tenants(id),
  vendor_id          uuid        NOT NULL REFERENCES vendors(id),
  idempotency_key    text        NOT NULL,
  buyer_email        text        NOT NULL,
  currency           char(3)     NOT NULL REFERENCES currencies(code),
  amount             bigint      NOT NULL CHECK (amount > 0),
  commission_bps     integer     NOT NULL CHECK (commission_bps BETWEEN 0 AND 10000),
  status             text        NOT NULL CHECK (status IN ('awaiting_payment', 'paid', 'settled')),
  paystack_reference text        NOT NULL UNIQUE,
  authorization_url  text,
  paystack_fee       bigint      CHECK (paystack_fee >= 0),
  refunded_amount    bigint      NOT NULL DEFAULT 0,       -- refunds not failed, in any stage
  paid_at            timestamptz,
  settled_at         timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key),
  CHECK (refunded_amount BETWEEN 0 AND amount)
);

-- Created when an order settles: the vendor's share sits in vendor:pending until
-- release_at (the refund window). Refunds in the window claw back from here.
CREATE TABLE payout_holds (
  id                uuid        PRIMARY KEY,
  tenant_id         uuid        NOT NULL REFERENCES tenants(id),
  order_id          uuid        NOT NULL UNIQUE REFERENCES orders(id),
  vendor_id         uuid        NOT NULL REFERENCES vendors(id),
  currency          char(3)     NOT NULL REFERENCES currencies(code),
  settled_amount    bigint      NOT NULL CHECK (settled_amount > 0),     -- T: escrow released at settlement
  vendor_amount     bigint      NOT NULL CHECK (vendor_amount >= 0),     -- V: vendor share of T
  commission_amount bigint      NOT NULL CHECK (commission_amount >= 0), -- C: platform share of T
  refunded_total    bigint      NOT NULL DEFAULT 0,   -- refunded after settlement
  vendor_refunded   bigint      NOT NULL DEFAULT 0,   -- part of refunded_total taken from the vendor
  release_at        timestamptz NOT NULL,
  status            text        NOT NULL CHECK (status IN ('pending', 'released')),
  released_at       timestamptz,
  CHECK (vendor_amount + commission_amount = settled_amount),
  CHECK (refunded_total BETWEEN 0 AND settled_amount),
  CHECK (vendor_refunded BETWEEN 0 AND vendor_amount),
  CHECK (refunded_total - vendor_refunded BETWEEN 0 AND commission_amount)
);
CREATE INDEX payout_holds_due_idx ON payout_holds (release_at) WHERE status = 'pending';

CREATE TABLE refunds (
  id                 uuid        PRIMARY KEY,
  tenant_id          uuid        NOT NULL REFERENCES tenants(id),
  order_id           uuid        NOT NULL REFERENCES orders(id),
  idempotency_key    text        NOT NULL,
  currency           char(3)     NOT NULL REFERENCES currencies(code),
  amount             bigint      NOT NULL CHECK (amount > 0),
  stage              text        NOT NULL CHECK (stage IN ('escrow', 'settled')),
  vendor_part        bigint      NOT NULL DEFAULT 0 CHECK (vendor_part >= 0),
  fee_part           bigint      NOT NULL DEFAULT 0 CHECK (fee_part >= 0),
  status             text        NOT NULL CHECK (status IN ('pending', 'processing', 'processed', 'failed', 'needs_review')),
  provider_refund_id text        UNIQUE,
  hold_journal_id    uuid        NOT NULL REFERENCES journal_entries(id),
  failure_reason     text,
  attempts           integer     NOT NULL DEFAULT 0,
  next_check_at      timestamptz NOT NULL DEFAULT now(),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key),
  CHECK (stage = 'settled' OR (vendor_part = 0 AND fee_part = 0)),
  CHECK (stage = 'escrow' OR vendor_part + fee_part = amount)
);
CREATE INDEX refunds_in_flight_idx ON refunds (order_id) WHERE status IN ('pending', 'processing', 'needs_review');

CREATE TABLE withdrawals (
  id                     uuid        PRIMARY KEY,     -- also the Paystack transfer reference
  tenant_id              uuid        NOT NULL REFERENCES tenants(id),
  vendor_id              uuid        NOT NULL REFERENCES vendors(id),
  idempotency_key        text        NOT NULL,
  currency               char(3)     NOT NULL REFERENCES currencies(code),
  amount                 bigint      NOT NULL CHECK (amount > 0),
  recipient_code         text        NOT NULL,
  status                 text        NOT NULL CHECK (status IN ('funds_held', 'transfer_pending', 'unknown', 'completed', 'failed', 'reversed')),
  hold_journal_id        uuid        NOT NULL REFERENCES journal_entries(id),
  provider_transfer_code text,
  failure_reason         text,
  attempts               integer     NOT NULL DEFAULT 0,
  next_check_at          timestamptz NOT NULL DEFAULT now(),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX withdrawals_in_flight_idx ON withdrawals (next_check_at) WHERE status IN ('funds_held', 'transfer_pending', 'unknown');

CREATE TABLE fx_quotes (
  id            uuid        PRIMARY KEY,
  tenant_id     uuid        NOT NULL REFERENCES tenants(id),
  vendor_id     uuid        NOT NULL REFERENCES vendors(id),
  from_currency char(3)     NOT NULL REFERENCES currencies(code),
  to_currency   char(3)     NOT NULL REFERENCES currencies(code),
  from_amount   bigint      NOT NULL CHECK (from_amount > 0),
  to_amount     bigint      NOT NULL CHECK (to_amount > 0),
  rate          text        NOT NULL,                  -- display only; amounts are authoritative
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz,
  journal_id    uuid        REFERENCES journal_entries(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (from_currency <> to_currency)
);

-- Things a human must look at: amount mismatches, unknown references,
-- refunds whose outcome at the provider is unknown.
CREATE TABLE recon_exceptions (
  id         bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  uuid        REFERENCES tenants(id),
  kind       text        NOT NULL,
  reference  text        NOT NULL,
  details    jsonb       NOT NULL DEFAULT '{}',
  status     text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, reference)
);
