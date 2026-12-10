-- Sign in with Google, and sandbox stores for the public demo.

-- Users who only ever sign in with Google have no password.
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;
ALTER TABLE users ADD COLUMN display_name text;

-- An external identity linked to a user. Keyed by the provider's stable subject
-- id, never by email: an email address can change hands, a Google `sub` can't.
CREATE TABLE user_identities (
  provider     text        NOT NULL CHECK (provider IN ('google')),
  subject      text        NOT NULL,
  user_id      uuid        NOT NULL REFERENCES users(id),
  email        text        NOT NULL,                 -- as verified by the provider at link time
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, subject),
  UNIQUE (user_id, provider)                         -- one Google account per user
);

-- Stores are normally onboarded by the marketplace. A tenant can opt in to
-- self-serve sandbox stores (filled with sample history) for unknown Google
-- users; the demo marketplace does, a real one wouldn't.
ALTER TABLE tenants ADD COLUMN sandbox_signups boolean NOT NULL DEFAULT false;
ALTER TABLE vendors ADD COLUMN sandbox boolean NOT NULL DEFAULT false;
CREATE INDEX vendors_sandbox_idx ON vendors (tenant_id) WHERE sandbox;
