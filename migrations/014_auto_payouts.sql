-- Automatic payouts (docs/DESIGN.md §29).
--
-- A vendor opts in, with a code from their authenticator app, and picks daily or
-- weekly (on a weekday) and a minimum. At 09:00 Lagos time the worker withdraws the
-- available balance, capped by the verification-level limits, through the same
-- path and checks as a manual withdrawal.

ALTER TABLE step_up_grants DROP CONSTRAINT step_up_grants_purpose_check;
ALTER TABLE step_up_grants ADD CONSTRAINT step_up_grants_purpose_check
  CHECK (purpose IN ('payout_account', 'manage_security', 'auto_payout'));

CREATE TABLE payout_schedules (
  vendor_id   uuid        PRIMARY KEY REFERENCES vendors (id),
  tenant_id   uuid        NOT NULL REFERENCES tenants (id),
  currency    text        NOT NULL,
  frequency   text        NOT NULL CHECK (frequency IN ('daily', 'weekly')),
  -- ISO weekday, 1 = Monday. Only for weekly.
  weekday     smallint    CHECK (weekday BETWEEN 1 AND 7),
  -- Don't send less than this (bank transfers cost the marketplace a fee each).
  min_amount  bigint      NOT NULL CHECK (min_amount > 0),
  created_by  text        NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payout_schedule_weekday CHECK ((frequency = 'weekly') = (weekday IS NOT NULL))
);
CREATE INDEX payout_schedules_tenant ON payout_schedules (tenant_id);

-- One row per vendor per Lagos day the schedule was due: inserting it is the claim,
-- so two workers can't both pay the same day. What happened is recorded on it.
CREATE TABLE payout_runs (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid        NOT NULL REFERENCES tenants (id),
  vendor_id     uuid        NOT NULL REFERENCES vendors (id),
  run_on        date        NOT NULL,
  currency      text        NOT NULL,
  status        text        NOT NULL CHECK (status IN ('started', 'paid', 'skipped')),
  amount        bigint      CHECK (amount > 0),
  withdrawal_id uuid        REFERENCES withdrawals (id),
  -- Why nothing was sent: below_minimum, payout_account_on_hold, kyc_required, ...
  reason        text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  CONSTRAINT payout_run_once_a_day UNIQUE (vendor_id, run_on),
  CONSTRAINT payout_run_outcome CHECK (
    (status = 'started' AND finished_at IS NULL)
    OR (status = 'paid' AND withdrawal_id IS NOT NULL AND amount IS NOT NULL AND finished_at IS NOT NULL)
    OR (status = 'skipped' AND reason IS NOT NULL AND finished_at IS NOT NULL))
);
CREATE INDEX payout_runs_vendor ON payout_runs (vendor_id, run_on DESC);
CREATE INDEX payout_runs_started ON payout_runs (created_at) WHERE status = 'started';

GRANT SELECT, INSERT, UPDATE, DELETE ON payout_schedules TO ledger_tenant;
GRANT SELECT, INSERT, UPDATE ON payout_runs TO ledger_tenant;
ALTER TABLE payout_schedules ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON payout_schedules TO ledger_tenant
  USING (tenant_id = current_setting('app.tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
ALTER TABLE payout_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON payout_runs TO ledger_tenant
  USING (tenant_id = current_setting('app.tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
