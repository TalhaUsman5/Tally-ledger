-- Step-up authentication (docs/DESIGN.md §25).
--
-- A signed-in session is enough to look around, not to change where money goes.
-- Those actions also need a fresh one-time code from the person's authenticator
-- app (or a recovery code), which a stolen session or refresh token doesn't have.

-- When this sign-in was proved with a password or Google, carried unchanged
-- through every refresh. "Signed in within the last 10 minutes" (required to set
-- up an authenticator) reads it from the access token's auth_time.
ALTER TABLE refresh_tokens ADD COLUMN authenticated_at timestamptz;
UPDATE refresh_tokens r SET authenticated_at = f.first_at
FROM (SELECT family_id, min(created_at) AS first_at FROM refresh_tokens GROUP BY family_id) f
WHERE f.family_id = r.family_id;
ALTER TABLE refresh_tokens
  ALTER COLUMN authenticated_at SET DEFAULT now(),
  ALTER COLUMN authenticated_at SET NOT NULL;

-- Authenticator apps (TOTP, RFC 6238). The shared secret is needed to check codes,
-- so it can't be hashed: it's sealed with AES-256-GCM, with the user's id as
-- associated data so a sealed secret copied to another user's row doesn't open.
CREATE TABLE user_authenticators (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid        NOT NULL REFERENCES users(id),
  kind           text        NOT NULL DEFAULT 'totp' CHECK (kind = 'totp'),
  secret_sealed  bytea       NOT NULL,
  -- The newest time step a code was accepted for: each code works once.
  last_used_step bigint,
  confirmed_at   timestamptz,                -- null while being set up
  removed_at     timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT authenticator_removed_after_created CHECK (removed_at IS NULL OR removed_at >= created_at)
);
-- One working authenticator per person, and at most one being set up.
CREATE UNIQUE INDEX user_authenticators_active_idx ON user_authenticators (user_id)
  WHERE confirmed_at IS NOT NULL AND removed_at IS NULL;
CREATE UNIQUE INDEX user_authenticators_pending_idx ON user_authenticators (user_id)
  WHERE confirmed_at IS NULL AND removed_at IS NULL;

-- For a lost phone. Random enough (50 bits) that a plain SHA-256 is safe to store.
-- Belong to one authenticator: removing it voids them.
CREATE TABLE recovery_codes (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  authenticator_id uuid        NOT NULL REFERENCES user_authenticators(id),
  code_hash        bytea       NOT NULL UNIQUE,
  used_at          timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX recovery_codes_unused_idx ON recovery_codes (authenticator_id) WHERE used_at IS NULL;

-- Proof of a fresh code, for one purpose, for 5 minutes, spent once. Spent in the
-- same transaction as the change it allows, so a change that fails (and rolls
-- back) leaves it usable for a retry.
CREATE TABLE step_up_grants (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid        NOT NULL REFERENCES tenants(id),
  user_id    uuid        NOT NULL REFERENCES users(id),
  purpose    text        NOT NULL CHECK (purpose IN ('payout_account', 'manage_security')),
  method     text        NOT NULL CHECK (method IN ('totp', 'recovery_code')),
  token_hash bytea       NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT step_up_grant_short_lived CHECK (expires_at <= created_at + interval '15 minutes')
);
CREATE INDEX step_up_grants_user_idx ON step_up_grants (user_id, created_at DESC);

-- Spent inside tenant transactions (a vendor's bank change); created by sign-in
-- code, which runs as the owner.
GRANT SELECT, UPDATE ON step_up_grants TO ledger_tenant;
ALTER TABLE step_up_grants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON step_up_grants TO ledger_tenant
  USING (tenant_id = current_setting('app.tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
