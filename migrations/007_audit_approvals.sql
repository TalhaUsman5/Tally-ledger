-- A tamper-evident audit log, and maker-checker approval for manual adjustments.
--
-- audit_events: who did what, to what, when, under which request. Append-only,
-- and hash-chained per tenant: each row stores the previous row's hash and
-- hash = sha256(prev_hash || canonical payload), computed here under a per-tenant
-- lock, so the chain can't fork. Editing or deleting any row (even as a superuser,
-- who can bypass the append-only trigger) breaks every hash after it; the
-- reconciliation check "audit_chain" recomputes the chain. Publishing the head
-- (GET /v1/ops/audit/head) somewhere outside the database makes a rewrite of the
-- whole chain detectable too.
--
-- approval_requests: an action one staff member proposes and another must approve
-- (four eyes). The database refuses an approval by the requester, and the
-- request's lifecycle is a state machine like the others (005).

CREATE TABLE audit_events (
  tenant_id   uuid        NOT NULL REFERENCES tenants (id),
  seq         bigint      NOT NULL,
  actor       text        NOT NULL,   -- user:<id>, service (the tenant's API key) or system
  action      text        NOT NULL,   -- e.g. approval.requested, journal.posted
  target_type text,
  target_id   text,
  details     jsonb       NOT NULL DEFAULT '{}',
  request_id  text,
  at          timestamptz NOT NULL DEFAULT now(),
  prev_hash   bytea       NOT NULL,
  hash        bytea       NOT NULL,
  PRIMARY KEY (tenant_id, seq)
);

-- The bytes each hash covers. jsonb prints in a canonical form (sorted keys, no
-- extra whitespace) and the time is printed in UTC, so the payload doesn't depend
-- on session settings.
CREATE FUNCTION audit_payload(e audit_events) RETURNS bytea LANGUAGE sql STABLE AS $$
  SELECT convert_to(concat_ws(E'\x1f',
    e.tenant_id::text, e.seq::text, e.actor, e.action, COALESCE(e.target_type, ''), COALESCE(e.target_id, ''),
    e.details::text, COALESCE(e.request_id, ''), to_char(e.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')
  ), 'UTF8')
$$;

-- The first row of each tenant's chain links to a fixed genesis value.
CREATE FUNCTION audit_genesis(tenant uuid) RETURNS bytea LANGUAGE sql IMMUTABLE AS $$
  SELECT sha256(convert_to('tally-audit-genesis:' || tenant::text, 'UTF8'))
$$;

CREATE FUNCTION audit_events_chain() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  last audit_events;
BEGIN
  -- One writer per tenant at a time, until commit: the chain stays linear.
  PERFORM pg_advisory_xact_lock(hashtextextended('audit:' || NEW.tenant_id::text, 0));
  SELECT * INTO last FROM audit_events WHERE tenant_id = NEW.tenant_id ORDER BY seq DESC LIMIT 1;
  NEW.seq := COALESCE(last.seq, 0) + 1;
  NEW.prev_hash := COALESCE(last.hash, audit_genesis(NEW.tenant_id));
  NEW.at := now();
  NEW.request_id := COALESCE(NEW.request_id, NULLIF(current_setting('app.context', true), ''));
  NEW.hash := sha256(NEW.prev_hash || audit_payload(NEW));
  RETURN NEW;
END $$;
CREATE TRIGGER audit_events_chain BEFORE INSERT ON audit_events
  FOR EACH ROW EXECUTE FUNCTION audit_events_chain();

CREATE FUNCTION audit_events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only' USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER audit_events_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION audit_events_append_only();

CREATE TABLE approval_requests (
  id            uuid        PRIMARY KEY,
  tenant_id     uuid        NOT NULL REFERENCES tenants (id),
  kind          text        NOT NULL CHECK (kind IN ('vendor_adjustment')),
  payload       jsonb       NOT NULL,
  memo          text        NOT NULL CHECK (length(memo) BETWEEN 5 AND 500),
  status        text        NOT NULL,
  requested_by  uuid        NOT NULL REFERENCES users (id),
  requested_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  decided_by    uuid        REFERENCES users (id),
  decided_at    timestamptz,
  decision_note text,
  journal_id    uuid        REFERENCES journal_entries (id),
  idempotency_key text      NOT NULL,
  UNIQUE (tenant_id, idempotency_key),
  -- Four eyes: whoever asked can't be the one who approves.
  CONSTRAINT four_eyes CHECK (status <> 'approved' OR decided_by <> requested_by),
  CHECK ((status = 'approved') = (journal_id IS NOT NULL)),
  CHECK ((status IN ('approved', 'rejected')) = (decided_by IS NOT NULL))
);
CREATE INDEX approval_requests_pending_idx ON approval_requests (tenant_id, requested_at) WHERE status = 'pending';

INSERT INTO status_transitions_allowed (entity, from_status, to_status) VALUES
  ('approval_request', NULL, 'pending'),
  ('approval_request', 'pending', 'approved'),
  ('approval_request', 'pending', 'rejected'),
  ('approval_request', 'pending', 'expired');

CREATE TRIGGER approval_requests_status_machine BEFORE INSERT OR UPDATE OF status ON approval_requests
  FOR EACH ROW EXECUTE FUNCTION enforce_status_transition('approval_request');

-- Row-level security, as in 006.
GRANT SELECT, INSERT ON audit_events TO ledger_tenant;
GRANT SELECT, INSERT, UPDATE ON approval_requests TO ledger_tenant;
ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_events TO ledger_tenant
  USING (tenant_id = current_setting('app.tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
ALTER TABLE approval_requests ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON approval_requests TO ledger_tenant
  USING (tenant_id = current_setting('app.tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
