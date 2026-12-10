-- =============================================================================
-- Ledger core: currencies, tenants, accounts, journals, postings, balances.
--
-- The rules that keep money correct are enforced HERE, not only in the app:
--   * every journal balances to zero per currency          (deferred trigger)
--   * a posting's currency equals its account's currency    (composite FK)
--   * postings/journals are append-only                     (triggers)
--   * postings can only be added by the tx that created the journal (trigger)
--   * a journal's accounts all belong to the journal's tenant (trigger)
--   * non-negative accounts never go below zero             (CHECK)
--   * each eager account's postings form a gap-free version chain (UNIQUE)
-- =============================================================================

CREATE TABLE currencies (
  code     char(3)  PRIMARY KEY CHECK (code ~ '^[A-Z]{3}$'),
  exponent smallint NOT NULL CHECK (exponent BETWEEN 0 AND 4)  -- minor units per major = 10^exponent
);
INSERT INTO currencies (code, exponent) VALUES
  ('NGN', 2), ('GHS', 2), ('KES', 2), ('ZAR', 2), ('USD', 2);

CREATE TABLE tenants (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  name                text        NOT NULL,
  api_key_hash        bytea       NOT NULL UNIQUE,                 -- sha256(api key); the key itself is never stored
  commission_bps      integer     NOT NULL DEFAULT 1000 CHECK (commission_bps BETWEEN 0 AND 10000),
  payout_hold_seconds integer     NOT NULL DEFAULT 604800 CHECK (payout_hold_seconds >= 0),  -- 7 days
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TYPE account_type AS ENUM ('asset', 'liability', 'equity', 'revenue', 'expense');

CREATE TABLE accounts (
  id             uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid         NOT NULL REFERENCES tenants(id),
  code           text         NOT NULL,           -- e.g. 'vendor:<uuid>:available', 'system:paystack_balance'
  type           account_type NOT NULL,
  currency       char(3)      NOT NULL REFERENCES currencies(code),
  allow_negative boolean      NOT NULL DEFAULT false,
  -- eager: balance row maintained (and row-locked) on every posting; used where an
  --        overdraft check is needed (wallets, escrow).
  -- lazy:  no balance row, no lock; balance = SUM(postings). Used for hot system
  --        accounts that every transaction touches and that may go negative.
  balance_mode   text         NOT NULL DEFAULT 'eager' CHECK (balance_mode IN ('eager', 'lazy')),
  created_at     timestamptz  NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code, currency),
  UNIQUE (id, currency),                           -- target of the postings composite FK
  CHECK (balance_mode = 'eager' OR allow_negative)  -- a lazy account cannot enforce a floor
);

CREATE TABLE account_balances (
  account_id     uuid        PRIMARY KEY REFERENCES accounts(id),
  balance        bigint      NOT NULL DEFAULT 0,   -- in the account's normal-balance direction
  version        bigint      NOT NULL DEFAULT 0,   -- number of postings applied
  allow_negative boolean     NOT NULL,             -- copied from accounts so the CHECK can see it
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT balance_non_negative CHECK (allow_negative OR balance >= 0)
);

CREATE TABLE journal_entries (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid        NOT NULL REFERENCES tenants(id),
  idempotency_key text        NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 255),
  request_hash    bytea       NOT NULL,            -- detects "same key, different request"
  kind            text        NOT NULL,
  reverses_id     uuid        REFERENCES journal_entries(id),
  metadata        jsonb       NOT NULL DEFAULT '{}',
  effective_at    timestamptz NOT NULL DEFAULT now(),  -- accounting date
  created_at      timestamptz NOT NULL DEFAULT now(),  -- system date
  created_txid    bigint      NOT NULL,                -- set by trigger; see postings_guard
  UNIQUE (tenant_id, idempotency_key)
);
-- A journal can be reversed at most once.
CREATE UNIQUE INDEX journal_entries_one_reversal ON journal_entries (reverses_id) WHERE reverses_id IS NOT NULL;

CREATE TABLE postings (
  id              bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  journal_id      uuid        NOT NULL REFERENCES journal_entries(id),
  account_id      uuid        NOT NULL,
  currency        char(3)     NOT NULL,
  amount          bigint      NOT NULL CHECK (amount <> 0),  -- minor units; +debit / -credit
  balance_after   bigint,                                    -- eager accounts only
  account_version bigint,                                    -- eager accounts only
  created_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (account_id, currency) REFERENCES accounts (id, currency),
  UNIQUE (account_id, account_version),
  CHECK ((balance_after IS NULL) = (account_version IS NULL))
);
CREATE INDEX postings_account_id_idx ON postings (account_id, id);
CREATE INDEX postings_journal_id_idx ON postings (journal_id);

-- --- journal_entries: stamp the creating transaction ------------------------
CREATE FUNCTION journal_entries_stamp_txid() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.created_txid := txid_current();
  RETURN NEW;
END $$;
CREATE TRIGGER journal_entries_stamp_txid BEFORE INSERT ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION journal_entries_stamp_txid();

-- --- postings: same transaction as the journal, same tenant -----------------
-- Without this, someone could later append a balanced pair to an old journal.
CREATE FUNCTION postings_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  j_tenant uuid;
  j_txid   bigint;
  a_tenant uuid;
BEGIN
  SELECT tenant_id, created_txid INTO j_tenant, j_txid FROM journal_entries WHERE id = NEW.journal_id;
  IF j_txid IS DISTINCT FROM txid_current() THEN
    RAISE EXCEPTION 'ledger: postings for journal % must be written in the transaction that created it', NEW.journal_id;
  END IF;
  SELECT tenant_id INTO a_tenant FROM accounts WHERE id = NEW.account_id;
  IF a_tenant IS DISTINCT FROM j_tenant THEN
    RAISE EXCEPTION 'ledger: account % does not belong to the journal''s tenant', NEW.account_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER postings_guard BEFORE INSERT ON postings
  FOR EACH ROW EXECUTE FUNCTION postings_guard();

-- --- postings: every journal balances per currency (checked at COMMIT) ------
CREATE FUNCTION assert_journal_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT count(*) FROM postings WHERE journal_id = NEW.journal_id) < 2 THEN
    RAISE EXCEPTION 'ledger: journal % has fewer than two postings', NEW.journal_id;
  END IF;
  IF EXISTS (
    SELECT 1 FROM postings WHERE journal_id = NEW.journal_id
    GROUP BY currency HAVING sum(amount) <> 0
  ) THEN
    RAISE EXCEPTION 'ledger: journal % does not balance', NEW.journal_id;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER postings_balanced
  AFTER INSERT ON postings DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION assert_journal_balanced();

-- --- append-only ------------------------------------------------------------
CREATE FUNCTION forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger: % is append-only; post a reversing entry instead', TG_TABLE_NAME;
END $$;
CREATE TRIGGER postings_append_only BEFORE UPDATE OR DELETE ON postings
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER postings_no_truncate BEFORE TRUNCATE ON postings
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER journal_entries_append_only BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER journal_entries_no_truncate BEFORE TRUNCATE ON journal_entries
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();

-- In production the app also connects as a role without UPDATE/DELETE on these
-- tables (see docs/DESIGN.md), so the triggers are the second line, not the first.
