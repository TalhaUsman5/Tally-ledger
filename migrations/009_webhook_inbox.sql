-- The webhook inbox, finished: what each event is about, whose it is, and a
-- dead-letter state.
--
-- Events were already stored first and applied by the worker with a lease and
-- backoff. Three gaps:
--   * The inbox read Paystack's event names to decide what to do. The provider
--     adapter now does that once, at ingest, and stores the subject in our own
--     terms: a charge, transfer or refund, and its reference.
--   * An event that failed 12 times just sat there unclaimed. It is now marked
--     dead, an alert fires, a reconciliation exception opens, and staff can
--     replay it once the cause is fixed.
--   * Nobody but the database owner could see the inbox. Each event now records
--     the tenant its subject belongs to, so a marketplace's staff can see and
--     replay their own events, through row-level security like everything else.

ALTER TABLE webhook_events
  ADD COLUMN subject_kind text CHECK (subject_kind IN ('charge', 'transfer', 'refund')),
  ADD COLUMN subject_ref  text,
  ADD COLUMN tenant_id    uuid REFERENCES tenants(id),
  ADD COLUMN dead_at      timestamptz,
  ADD CONSTRAINT webhook_subject CHECK ((subject_kind IS NULL) = (subject_ref IS NULL)),
  ADD CONSTRAINT webhook_dead_or_processed CHECK (dead_at IS NULL OR processed_at IS NULL);

-- The tenant whose order, withdrawal or refund an event is about. NULL when no
-- such object exists (yet: a refund webhook can arrive before the provider's
-- answer to our request does).
CREATE FUNCTION webhook_subject_tenant(kind text, ref text) RETURNS uuid
LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF kind = 'charge' THEN
    RETURN (SELECT tenant_id FROM orders WHERE paystack_reference = ref);
  ELSIF kind = 'transfer' AND ref ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
    RETURN (SELECT tenant_id FROM withdrawals WHERE id = ref::uuid);
  ELSIF kind = 'refund' THEN
    RETURN (SELECT tenant_id FROM refunds WHERE provider_refund_id = ref);
  END IF;
  RETURN NULL;
END $$;

-- Backfill. Paystack has been the only provider, so its event names apply.
UPDATE webhook_events SET
  subject_kind = s.kind,
  subject_ref  = s.ref
FROM (
  SELECT id,
         CASE WHEN event_type = 'charge.success' THEN 'charge'
              WHEN event_type IN ('transfer.success', 'transfer.failed', 'transfer.reversed') THEN 'transfer'
              WHEN event_type LIKE 'refund.%' THEN 'refund' END AS kind,
         NULLIF(CASE WHEN event_type LIKE 'refund.%'
                     THEN COALESCE(payload->'data'->>'id', payload->'data'->>'refund_id')
                     ELSE payload->'data'->>'reference' END, '') AS ref
  FROM webhook_events
) s
WHERE webhook_events.id = s.id AND s.kind IS NOT NULL AND s.ref IS NOT NULL;

UPDATE webhook_events SET tenant_id = webhook_subject_tenant(subject_kind, subject_ref) WHERE subject_kind IS NOT NULL;

-- Events the old worker had given up on (12 attempts) are dead letters now.
UPDATE webhook_events SET dead_at = COALESCE(locked_until, now()) WHERE processed_at IS NULL AND attempts >= 12;

DROP INDEX webhook_events_pending_idx;
CREATE INDEX webhook_events_pending_idx ON webhook_events (id) WHERE processed_at IS NULL AND dead_at IS NULL;
CREATE INDEX webhook_events_tenant_idx ON webhook_events (tenant_id, id DESC) WHERE tenant_id IS NOT NULL;

-- Staff see their own events and may replay dead ones (an UPDATE). Ingest and
-- processing stay with the owner role: they run before the tenant is known.
GRANT SELECT, UPDATE ON webhook_events TO ledger_tenant;
ALTER TABLE webhook_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON webhook_events TO ledger_tenant
  USING (tenant_id = current_setting('app.tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
