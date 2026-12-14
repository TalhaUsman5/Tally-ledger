-- Where a vendor's money goes: verified bank accounts, and a hold after a change.
--
-- Until now a vendor had one opaque Paystack recipient code, set by whoever
-- created the vendor and never checked against a bank. Taking over a vendor's
-- login was enough to redirect their next payout. Now:
--
--   * A payout account is a bank and account number whose holder's name the
--     bank has confirmed (Paystack's account resolution). The vendor sees that
--     name and must confirm it before it's saved.
--   * Changing it starts a hold: withdrawals to the new account wait
--     tenants.bank_change_hold_seconds (24 hours by default), the vendor's
--     users are notified, and the change is audited. A stolen login can still
--     change the account, but the real vendor hears about it while there's
--     time to stop it. The first account a vendor adds has no hold.
--   * Rows are never edited, only replaced, so the history of where a vendor's
--     money was sent is kept.

ALTER TABLE tenants ADD COLUMN bank_change_hold_seconds integer NOT NULL DEFAULT 86400
  CHECK (bank_change_hold_seconds BETWEEN 0 AND 30 * 86400);

CREATE TABLE payout_accounts (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid        NOT NULL REFERENCES tenants(id),
  vendor_id      uuid        NOT NULL REFERENCES vendors(id),
  -- verified: the bank confirmed the holder's name. legacy: a recipient code set
  -- before verification existed (or by the marketplace's API), bank unknown.
  source         text        NOT NULL CHECK (source IN ('verified', 'legacy')),
  bank_code      text,
  bank_name      text,
  account_number text        CHECK (account_number ~ '^[0-9]{10}$'),
  account_name   text,
  recipient_code text        NOT NULL,
  status         text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'replaced')),
  usable_from    timestamptz NOT NULL,
  created_by     text        NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  replaced_at    timestamptz,
  CONSTRAINT payout_account_verified CHECK (
    (source = 'verified') = (bank_code IS NOT NULL AND bank_name IS NOT NULL AND account_number IS NOT NULL AND account_name IS NOT NULL)),
  CONSTRAINT payout_account_replaced CHECK ((status = 'replaced') = (replaced_at IS NOT NULL))
);
CREATE UNIQUE INDEX payout_accounts_one_active ON payout_accounts (vendor_id) WHERE status = 'active';
CREATE INDEX payout_accounts_vendor_idx ON payout_accounts (vendor_id, created_at DESC);

-- Replace, never edit: the only change allowed is active -> replaced.
CREATE FUNCTION payout_accounts_replace_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'active' OR NEW.status <> 'replaced'
     OR (to_jsonb(NEW) - 'status' - 'replaced_at') <> (to_jsonb(OLD) - 'status' - 'replaced_at') THEN
    RAISE EXCEPTION 'payout accounts are replaced, never edited'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payout_account_immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payout_accounts_replace_only BEFORE UPDATE ON payout_accounts
  FOR EACH ROW EXECUTE FUNCTION payout_accounts_replace_only();
CREATE FUNCTION payout_accounts_no_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'payout accounts are kept as history, never deleted' USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER payout_accounts_no_delete BEFORE DELETE OR TRUNCATE ON payout_accounts
  FOR EACH STATEMENT EXECUTE FUNCTION payout_accounts_no_delete();

-- Existing recipient codes become legacy accounts, usable as before.
INSERT INTO payout_accounts (tenant_id, vendor_id, source, recipient_code, usable_from, created_by, created_at)
SELECT tenant_id, id, 'legacy', paystack_recipient_code, created_at, 'migration 010', created_at
FROM vendors WHERE paystack_recipient_code IS NOT NULL AND paystack_recipient_code <> '';

ALTER TABLE vendors DROP COLUMN paystack_recipient_code;

-- Which account each withdrawal was sent to (NULL for ones from before this).
ALTER TABLE withdrawals ADD COLUMN payout_account_id uuid REFERENCES payout_accounts(id);

-- The backstop for the hold: a withdrawal must go to the vendor's active
-- account, and only once its hold is over. The service checks first and
-- explains; this catches any path that doesn't.
CREATE FUNCTION withdrawals_check_payout_account() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  acct payout_accounts%ROWTYPE;
BEGIN
  IF NEW.payout_account_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO acct FROM payout_accounts WHERE id = NEW.payout_account_id;
  IF acct.vendor_id <> NEW.vendor_id OR acct.status <> 'active' OR acct.recipient_code <> NEW.recipient_code THEN
    RAISE EXCEPTION 'withdrawal % is not to the vendor''s current payout account', NEW.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payout_account_current';
  END IF;
  IF acct.usable_from > NEW.created_at THEN
    RAISE EXCEPTION 'payout account % is on hold until %', acct.id, acct.usable_from
      USING ERRCODE = 'check_violation', CONSTRAINT = 'payout_account_on_hold';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER withdrawals_check_payout_account BEFORE INSERT ON withdrawals
  FOR EACH ROW EXECUTE FUNCTION withdrawals_check_payout_account();

GRANT SELECT, INSERT, UPDATE ON payout_accounts TO ledger_tenant;
ALTER TABLE payout_accounts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON payout_accounts TO ledger_tenant
  USING (tenant_id = current_setting('app.tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
