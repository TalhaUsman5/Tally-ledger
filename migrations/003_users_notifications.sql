-- People who sign in: vendors (mobile app / dashboard) and marketplace staff.
-- Machine callers (the marketplace backend) keep using tenant API keys.

CREATE TABLE users (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid        NOT NULL REFERENCES tenants(id),
  email         text        NOT NULL CHECK (email = lower(email) AND position('@' IN email) > 1),
  password_hash text        NOT NULL,                       -- scrypt$N$r$p$salt$hash
  role          text        NOT NULL CHECK (role IN ('vendor', 'ops', 'admin')),
  vendor_id     uuid        REFERENCES vendors(id),
  disabled_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- A vendor user belongs to exactly one vendor; staff belong to none.
  CHECK ((role = 'vendor') = (vendor_id IS NOT NULL))
);
-- Email is unique across tenants, so login needs no tenant picker.
CREATE UNIQUE INDEX users_email_idx ON users (email);
CREATE INDEX users_vendor_idx ON users (vendor_id) WHERE vendor_id IS NOT NULL;

-- Opaque refresh tokens, rotated on every use. Only a SHA-256 is stored.
-- A family is one sign-in on one device; presenting an already-rotated token
-- means it was copied, so the whole family is revoked.
CREATE TABLE refresh_tokens (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid        NOT NULL REFERENCES users(id),
  family_id   uuid        NOT NULL,
  token_hash  bytea       NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  replaced_by uuid        REFERENCES refresh_tokens(id),
  device      text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refresh_tokens_family_idx ON refresh_tokens (family_id) WHERE revoked_at IS NULL;

-- Expo push tokens, one row per device install.
CREATE TABLE push_tokens (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid        NOT NULL REFERENCES users(id),
  token        text        NOT NULL UNIQUE,
  platform     text        NOT NULL CHECK (platform IN ('ios', 'android', 'web')),
  disabled_at  timestamptz,                                  -- Expo said DeviceNotRegistered
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX push_tokens_user_idx ON push_tokens (user_id) WHERE disabled_at IS NULL;

-- In-app notifications, derived from outbox events. The unique key makes the
-- (at-least-once) outbox relay idempotent: a replayed event adds nothing.
CREATE TABLE notifications (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid        NOT NULL REFERENCES tenants(id),
  user_id           uuid        NOT NULL REFERENCES users(id),
  outbox_id         bigint      NOT NULL REFERENCES outbox(id),
  kind              text        NOT NULL,
  title             text        NOT NULL,
  body              text        NOT NULL,
  data              jsonb       NOT NULL DEFAULT '{}',
  read_at           timestamptz,
  push_status       text        NOT NULL DEFAULT 'pending' CHECK (push_status IN ('pending', 'sent', 'skipped', 'failed')),
  push_attempts     integer     NOT NULL DEFAULT 0,
  push_locked_until timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (outbox_id, user_id)
);
CREATE INDEX notifications_user_idx ON notifications (user_id, created_at DESC, id DESC);
CREATE INDEX notifications_push_pending_idx ON notifications (created_at) WHERE push_status = 'pending';

-- One row per (notification, device): Expo's ticket, then its receipt.
CREATE TABLE push_deliveries (
  notification_id uuid        NOT NULL REFERENCES notifications(id),
  push_token_id   uuid        NOT NULL REFERENCES push_tokens(id),
  ticket_id       text,
  status          text        NOT NULL CHECK (status IN ('ticketed', 'delivered', 'error')),
  error           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  checked_at      timestamptz,
  PRIMARY KEY (notification_id, push_token_id)
);
CREATE INDEX push_deliveries_unchecked_idx ON push_deliveries (created_at) WHERE status = 'ticketed';
