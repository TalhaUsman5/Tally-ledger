-- State machines for orders, payout holds, refunds and withdrawals, enforced by
-- the database, with an append-only log of every status change.
--
--   * status_transitions_allowed lists each machine's legal moves; a NULL
--     from_status is a legal initial status (on INSERT).
--   * enforce_status_transition (BEFORE INSERT OR UPDATE OF status) refuses any
--     other move, from whichever code path, and logs the legal ones in the same
--     statement, so the log can't miss a change or record one that rolled back.
--   * Each log row carries the failure reason (when the row has one) and the
--     app.context setting: the request id or job run that made the change.
--
-- The application declares the same machines in src/marketplace/state-machines.ts;
-- a test fails if the two drift apart.

CREATE TABLE status_transitions_allowed (
  entity      text NOT NULL,
  from_status text,
  to_status   text NOT NULL,
  UNIQUE NULLS NOT DISTINCT (entity, from_status, to_status)
);

INSERT INTO status_transitions_allowed (entity, from_status, to_status) VALUES
  ('order', NULL, 'awaiting_payment'),
  ('order', 'awaiting_payment', 'paid'),
  ('order', 'paid', 'settled'),

  ('payout_hold', NULL, 'pending'),
  ('payout_hold', 'pending', 'released'),

  ('refund', NULL, 'pending'),
  ('refund', 'pending', 'processing'),
  ('refund', 'pending', 'needs_review'),
  ('refund', 'pending', 'processed'),
  ('refund', 'pending', 'failed'),
  ('refund', 'processing', 'processed'),
  ('refund', 'processing', 'failed'),
  ('refund', 'needs_review', 'processed'),
  ('refund', 'needs_review', 'failed'),

  ('withdrawal', NULL, 'funds_held'),
  ('withdrawal', 'funds_held', 'transfer_pending'),
  ('withdrawal', 'funds_held', 'unknown'),
  ('withdrawal', 'funds_held', 'completed'),
  ('withdrawal', 'funds_held', 'failed'),
  ('withdrawal', 'funds_held', 'reversed'),
  ('withdrawal', 'transfer_pending', 'unknown'),
  ('withdrawal', 'transfer_pending', 'completed'),
  ('withdrawal', 'transfer_pending', 'failed'),
  ('withdrawal', 'transfer_pending', 'reversed'),
  ('withdrawal', 'unknown', 'transfer_pending'),
  ('withdrawal', 'unknown', 'completed'),
  ('withdrawal', 'unknown', 'failed'),
  ('withdrawal', 'unknown', 'reversed'),
  ('withdrawal', 'completed', 'reversed');

CREATE TABLE status_transitions (
  id          bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   uuid        NOT NULL REFERENCES tenants (id),
  entity      text        NOT NULL,
  entity_id   uuid        NOT NULL,
  from_status text,
  to_status   text        NOT NULL,
  reason      text,
  context     text,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX status_transitions_entity_idx ON status_transitions (entity_id, id);

CREATE FUNCTION status_transitions_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'status_transitions is append-only' USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER status_transitions_append_only BEFORE UPDATE OR DELETE ON status_transitions
  FOR EACH ROW EXECUTE FUNCTION status_transitions_append_only();

CREATE FUNCTION enforce_status_transition() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  machine text := TG_ARGV[0];
  previous text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
      RETURN NEW;
    END IF;
    previous := OLD.status;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM status_transitions_allowed
    WHERE entity = machine AND from_status IS NOT DISTINCT FROM previous AND to_status = NEW.status
  ) THEN
    RAISE EXCEPTION 'illegal % status change: % -> %', machine, COALESCE(previous, '(new)'), NEW.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'status_transition';
  END IF;
  INSERT INTO status_transitions (tenant_id, entity, entity_id, from_status, to_status, reason, context, at)
  VALUES (
    NEW.tenant_id, machine, NEW.id, previous, NEW.status,
    CASE WHEN NEW.status IN ('failed', 'unknown', 'needs_review', 'reversed') THEN to_jsonb(NEW) ->> 'failure_reason' END,
    NULLIF(current_setting('app.context', true), ''),
    -- The demo history importer back-dates its changes; everything else happens now.
    COALESCE(NULLIF(current_setting('app.effective_at', true), '')::timestamptz, now())
  );
  RETURN NEW;
END $$;

CREATE TRIGGER orders_status_machine BEFORE INSERT OR UPDATE OF status ON orders
  FOR EACH ROW EXECUTE FUNCTION enforce_status_transition('order');
CREATE TRIGGER payout_holds_status_machine BEFORE INSERT OR UPDATE OF status ON payout_holds
  FOR EACH ROW EXECUTE FUNCTION enforce_status_transition('payout_hold');
CREATE TRIGGER refunds_status_machine BEFORE INSERT OR UPDATE OF status ON refunds
  FOR EACH ROW EXECUTE FUNCTION enforce_status_transition('refund');
CREATE TRIGGER withdrawals_status_machine BEFORE INSERT OR UPDATE OF status ON withdrawals
  FOR EACH ROW EXECUTE FUNCTION enforce_status_transition('withdrawal');

-- Rows that existed before this migration: their history starts with their
-- status at upgrade time, marked as such.
INSERT INTO status_transitions (tenant_id, entity, entity_id, from_status, to_status, context, at)
SELECT tenant_id, 'order', id, NULL, status, 'migration 005: status at upgrade', created_at FROM orders
UNION ALL
SELECT h.tenant_id, 'payout_hold', h.id, NULL, h.status, 'migration 005: status at upgrade', COALESCE(o.settled_at, o.created_at)
FROM payout_holds h JOIN orders o ON o.id = h.order_id
UNION ALL
SELECT tenant_id, 'refund', id, NULL, status, 'migration 005: status at upgrade', created_at FROM refunds
UNION ALL
SELECT tenant_id, 'withdrawal', id, NULL, status, 'migration 005: status at upgrade', created_at FROM withdrawals;
