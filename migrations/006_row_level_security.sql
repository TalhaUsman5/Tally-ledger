-- Row-level security: a second wall between tenants.
--
-- The app's queries already filter by tenant_id. This makes the database enforce
-- it too, so one forgotten "AND tenant_id = $1" can't show or change another
-- tenant's rows. Work done for one tenant (a vendor's portal, a marketplace's API
-- call) runs as ledger_tenant with app.tenant_id set:
--
--   BEGIN; SET LOCAL ROLE ledger_tenant; SELECT set_config('app.tenant_id', '<uuid>', true); ...
--
-- (Database.tx(fn, { tenantId }) in src/db/database.ts). The policies below apply
-- to that role only. Work that spans tenants by design (the background jobs,
-- webhooks matched by Paystack reference, sign-in, migrations) keeps the owner
-- role, which RLS doesn't restrict (ENABLE, not FORCE).
--
-- Fails closed: app.tenant_id unset is an error, not "all tenants", and a table
-- the role has no grant on can't be read at all. test/rls.spec.ts checks that
-- every table with a tenant_id has a policy.
--
-- Needs CREATEROLE (Neon's owner role has it): ledger_tenant is created here and
-- granted to the migrating role with SET (so it can switch to it) but not INHERIT.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ledger_tenant') THEN
    CREATE ROLE ledger_tenant NOLOGIN;
  END IF;
END $$;
GRANT ledger_tenant TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;

GRANT USAGE ON SCHEMA public TO ledger_tenant;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ledger_tenant;
GRANT SELECT ON currencies, status_transitions_allowed TO ledger_tenant;
GRANT SELECT, INSERT, UPDATE ON
  tenants, vendors, users, accounts, account_balances, journal_entries, postings,
  orders, payout_holds, refunds, withdrawals, fx_quotes, notifications, outbox,
  idempotency_requests, recon_exceptions, status_transitions
TO ledger_tenant;
GRANT SELECT, INSERT, UPDATE, DELETE ON push_tokens TO ledger_tenant;

-- Tables with a tenant_id column.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'vendors', 'users', 'accounts', 'journal_entries', 'orders', 'payout_holds', 'refunds',
    'withdrawals', 'fx_quotes', 'notifications', 'outbox', 'idempotency_requests',
    'recon_exceptions', 'status_transitions'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      $p$CREATE POLICY tenant_isolation ON %I TO ledger_tenant
           USING (tenant_id = current_setting('app.tenant_id')::uuid)
           WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid)$p$, t);
  END LOOP;
END $$;

-- The tenant itself.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants TO ledger_tenant
  USING (id = current_setting('app.tenant_id')::uuid)
  WITH CHECK (id = current_setting('app.tenant_id')::uuid);

-- Tables owned through a parent: postings and cached balances through their
-- account, device tokens through their user. (The subqueries are themselves
-- filtered by the parents' policies.)
ALTER TABLE postings ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON postings TO ledger_tenant
  USING (account_id IN (SELECT id FROM accounts))
  WITH CHECK (account_id IN (SELECT id FROM accounts));

ALTER TABLE account_balances ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON account_balances TO ledger_tenant
  USING (account_id IN (SELECT id FROM accounts))
  WITH CHECK (account_id IN (SELECT id FROM accounts));

ALTER TABLE push_tokens ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON push_tokens TO ledger_tenant
  USING (user_id IN (SELECT id FROM users))
  WITH CHECK (user_id IN (SELECT id FROM users));
