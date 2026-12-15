-- Verification levels (KYC tiers) and withdrawal limits (docs/DESIGN.md §26).
--
-- How much a vendor can take out depends on how well the marketplace knows who
-- they are:
--   0  signed up: can sell, can't withdraw
--   1  identity checked (BVN, matching their checked bank account's name)
--   2  business checked (by the marketplace's staff, four eyes, or its own backend)
-- Limits are per withdrawal, per rolling 24 hours and per rolling 30 days, per
-- level and currency. The app checks them for a clear message; a trigger checks
-- them again, so no code path can skip them.

ALTER TABLE vendors ADD COLUMN kyc_tier smallint NOT NULL DEFAULT 0
  CONSTRAINT vendor_kyc_tier CHECK (kyc_tier BETWEEN 0 AND 2);
-- Vendors from before this keep withdrawing as they did: level 1, not 0.
UPDATE vendors SET kyc_tier = 1;

-- tenant_id NULL: the default for every marketplace. A marketplace's own row for
-- a (tier, currency) replaces the default.
CREATE TABLE kyc_limits (
  tenant_id      uuid        REFERENCES tenants(id),
  tier           smallint    NOT NULL CHECK (tier BETWEEN 1 AND 2),
  currency       char(3)     NOT NULL REFERENCES currencies(code),
  per_withdrawal bigint      NOT NULL CHECK (per_withdrawal > 0),
  daily          bigint      NOT NULL,
  monthly        bigint      NOT NULL,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT kyc_limits_ordered CHECK (per_withdrawal <= daily AND daily <= monthly)
);
CREATE UNIQUE INDEX kyc_limits_key ON kyc_limits (coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'), tier, currency);

-- Minor units. Level 1 fits a small online seller (₦500,000 a withdrawal, ₦1m a
-- day, ₦5m in 30 days); level 2 is twenty times that.
INSERT INTO kyc_limits (tenant_id, tier, currency, per_withdrawal, daily, monthly)
SELECT NULL, m.tier, l.currency, l.per_withdrawal * 100 * m.factor, l.daily * 100 * m.factor, l.monthly * 100 * m.factor
FROM (VALUES
  -- level 1, in major units: per withdrawal, 24 hours, 30 days
  ('NGN', 500000, 1000000, 5000000),
  ('USD',   1000,    2000,   10000),
  ('GHS',   7500,   15000,   75000),
  ('KES',  75000,  150000,  750000),
  ('ZAR',  10000,   20000,  100000)
) AS l(currency, per_withdrawal, daily, monthly)
CROSS JOIN (VALUES (1::smallint, 1::bigint), (2::smallint, 20::bigint)) AS m(tier, factor);

-- For sums over a vendor's recent withdrawals.
CREATE INDEX withdrawals_vendor_recent_idx ON withdrawals (vendor_id, currency, created_at);

-- What a vendor may withdraw in a currency at a moment: their level, its limits
-- (NULL: none set, so nothing is allowed), and what they've taken in the 24 hours
-- and 30 days before. Failed and reversed withdrawals gave the money back, so they
-- don't count. No upper bound on created_at: a withdrawal whose transaction began
-- later but committed first has a later timestamp and still has to count. One
-- definition, used by the app and the trigger.
CREATE FUNCTION withdrawal_allowance(p_vendor uuid, p_currency char(3), p_at timestamptz)
RETURNS TABLE (tier smallint, per_withdrawal bigint, daily bigint, monthly bigint, used_day bigint, used_month bigint)
LANGUAGE sql STABLE AS $$
  SELECT v.kyc_tier, l.per_withdrawal, l.daily, l.monthly,
    coalesce((SELECT sum(w.amount) FROM withdrawals w
              WHERE w.vendor_id = v.id AND w.currency = p_currency AND w.status NOT IN ('failed', 'reversed')
                AND w.created_at > p_at - interval '24 hours'), 0)::bigint,
    coalesce((SELECT sum(w.amount) FROM withdrawals w
              WHERE w.vendor_id = v.id AND w.currency = p_currency AND w.status NOT IN ('failed', 'reversed')
                AND w.created_at > p_at - interval '30 days'), 0)::bigint
  FROM vendors v
  LEFT JOIN LATERAL (
    SELECT k.per_withdrawal, k.daily, k.monthly FROM kyc_limits k
    WHERE k.tier = v.kyc_tier AND k.currency = p_currency AND (k.tenant_id = v.tenant_id OR k.tenant_id IS NULL)
    ORDER BY k.tenant_id NULLS LAST LIMIT 1
  ) l ON true
  WHERE v.id = p_vendor
$$;

CREATE FUNCTION withdrawals_check_limits() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  a record;
BEGIN
  -- One withdrawal at a time per vendor, so two can't each fit under a limit
  -- that together they break. (NO KEY: orders referencing the vendor aren't blocked.)
  PERFORM 1 FROM vendors WHERE id = NEW.vendor_id FOR NO KEY UPDATE;
  SELECT * INTO a FROM withdrawal_allowance(NEW.vendor_id, NEW.currency, NEW.created_at);
  IF a.tier = 0 THEN
    RAISE EXCEPTION 'vendor % has not been verified (level 0) and cannot withdraw', NEW.vendor_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'kyc_required';
  END IF;
  IF a.per_withdrawal IS NULL OR NEW.amount > a.per_withdrawal
     OR a.used_day + NEW.amount > a.daily OR a.used_month + NEW.amount > a.monthly THEN
    RAISE EXCEPTION 'withdrawal of % % exceeds the level % limits for vendor %', NEW.amount, NEW.currency, a.tier, NEW.vendor_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'withdrawal_limit_exceeded';
  END IF;
  RETURN NEW;
END $$;
-- Named to fire after withdrawals_check_payout_account (triggers run in name order).
CREATE TRIGGER withdrawals_limits BEFORE INSERT ON withdrawals
  FOR EACH ROW EXECUTE FUNCTION withdrawals_check_limits();

-- Identity checks: what was asked and what came back. Never the full BVN: the
-- last four digits are enough to recognise it, and a stored BVN is a liability.
CREATE TABLE kyc_checks (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid        NOT NULL REFERENCES tenants(id),
  vendor_id      uuid        NOT NULL REFERENCES vendors(id),
  kind           text        NOT NULL CHECK (kind = 'bvn'),
  outcome        text        NOT NULL CHECK (outcome IN ('verified', 'name_mismatch', 'not_found')),
  id_last4       text        NOT NULL CHECK (id_last4 ~ '^[0-9]{4}$'),
  name_on_record text,                       -- as the registry gave it
  compared_with  text,                       -- the bank account name it was matched against
  provider_ref   text,
  created_by     text        NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX kyc_checks_vendor_idx ON kyc_checks (vendor_id, created_at DESC);

-- Staff can ask for a vendor's level to change; another staff member approves.
ALTER TABLE approval_requests DROP CONSTRAINT approval_requests_kind_check;
ALTER TABLE approval_requests ADD CONSTRAINT approval_requests_kind_check
  CHECK (kind IN ('vendor_adjustment', 'kyc_tier_change'));
-- Only adjustments post a journal when approved. The old rule (approved <=> a
-- journal) was an unnamed CHECK, so find it by what it says.
DO $$
DECLARE c text;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'approval_requests'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%journal_id IS NOT NULL%'
  LOOP
    EXECUTE format('ALTER TABLE approval_requests DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
ALTER TABLE approval_requests ADD CONSTRAINT approval_journal
  CHECK ((status = 'approved' AND kind = 'vendor_adjustment') = (journal_id IS NOT NULL));

GRANT SELECT, INSERT, UPDATE ON kyc_limits, kyc_checks TO ledger_tenant;
ALTER TABLE kyc_limits ENABLE ROW LEVEL SECURITY;
-- Everyone reads the defaults (tenant_id NULL); a marketplace writes only its own rows.
CREATE POLICY tenant_isolation ON kyc_limits TO ledger_tenant
  USING (tenant_id IS NULL OR tenant_id = current_setting('app.tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
ALTER TABLE kyc_checks ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON kyc_checks TO ledger_tenant
  USING (tenant_id = current_setting('app.tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
