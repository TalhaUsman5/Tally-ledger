-- Closing the books.
--
-- A tenant closes its books through a month end (tenants.books_closed_through).
-- From then on no journal may be dated on or before that day: a correction is
-- posted in the open period, dated when it is made, so a closed month's numbers
-- never change after they were reported. The date only moves forward.
--
-- Closing snapshots every account's balance at the close date (balance_snapshots).
-- The reconciliation check closed_periods recomputes them from the postings, and
-- a balance "as of" any date starts from the nearest snapshot instead of the
-- account's first posting.
--
-- Dates are UTC calendar days.

ALTER TABLE tenants ADD COLUMN books_closed_through date;

CREATE TABLE balance_snapshots (
  tenant_id  uuid        NOT NULL REFERENCES tenants (id),
  account_id uuid        NOT NULL REFERENCES accounts (id),
  as_of      date        NOT NULL,           -- end of this UTC day
  currency   char(3)     NOT NULL,
  balance    bigint      NOT NULL,           -- in the account's normal direction, like account_balances
  postings   bigint      NOT NULL,           -- how many postings it sums
  taken_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, as_of)
);
CREATE INDEX balance_snapshots_tenant_idx ON balance_snapshots (tenant_id, as_of);

-- Books close forwards only.
CREATE FUNCTION books_close_forward_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.books_closed_through IS NOT NULL
     AND (NEW.books_closed_through IS NULL OR NEW.books_closed_through < OLD.books_closed_through) THEN
    RAISE EXCEPTION 'books cannot be reopened (closed through %)', OLD.books_closed_through
      USING ERRCODE = 'check_violation', CONSTRAINT = 'books_closed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tenants_books_forward_only BEFORE UPDATE OF books_closed_through ON tenants
  FOR EACH ROW EXECUTE FUNCTION books_close_forward_only();

-- No journal dated inside a closed period. The shared advisory lock pairs with the
-- exclusive one a close takes: a close waits for journals already being written
-- and later journals wait for the close, so none slips in under its snapshot.
CREATE FUNCTION journal_entries_open_period() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  closed date;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('books:' || NEW.tenant_id::text, 0));
  SELECT books_closed_through INTO closed FROM tenants WHERE id = NEW.tenant_id;
  IF closed IS NOT NULL AND (NEW.effective_at AT TIME ZONE 'UTC')::date <= closed THEN
    RAISE EXCEPTION 'books are closed through %; date the entry after that', closed
      USING ERRCODE = 'check_violation', CONSTRAINT = 'books_closed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER journal_entries_open_period BEFORE INSERT ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION journal_entries_open_period();

CREATE FUNCTION balance_snapshots_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'balance_snapshots is append-only' USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER balance_snapshots_append_only BEFORE UPDATE OR DELETE ON balance_snapshots
  FOR EACH ROW EXECUTE FUNCTION balance_snapshots_append_only();

-- Row-level security, as in 006.
GRANT SELECT, INSERT ON balance_snapshots TO ledger_tenant;
ALTER TABLE balance_snapshots ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON balance_snapshots TO ledger_tenant
  USING (tenant_id = current_setting('app.tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
