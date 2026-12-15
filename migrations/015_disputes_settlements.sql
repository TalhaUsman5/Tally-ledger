-- Chargebacks (docs/DESIGN.md §30) and three-way settlement reconciliation (§31).

-- ---- Chargebacks ----------------------------------------------------------------
--
-- A buyer's bank can reverse a card payment weeks after the sale. When Paystack
-- tells us a dispute has opened, the disputed amount is set aside at once, in an
-- account of its own (dispute:<id>), so it can't be withdrawn while the dispute
-- runs. It comes out of the order's escrow if the order isn't settled yet;
-- otherwise, like a refund, from the vendor's share (their pending balance, then
-- their available balance, and any shortfall becomes a debt that their next
-- sales repay) and from the marketplace's commission and the VAT on it.
--   won:  everything goes back where it came from.
--   lost: the money goes to the buyer, out of our Paystack balance.

-- Open and lost disputes. A refund can't also give that money back.
ALTER TABLE orders ADD COLUMN disputed_amount bigint NOT NULL DEFAULT 0
  CONSTRAINT order_disputed_amount CHECK (disputed_amount >= 0);
ALTER TABLE orders ADD CONSTRAINT order_returned_amount CHECK (refunded_amount + disputed_amount <= amount);

CREATE TABLE disputes (
  id                  uuid        PRIMARY KEY,
  tenant_id           uuid        NOT NULL REFERENCES tenants (id),
  order_id            uuid        NOT NULL REFERENCES orders (id),
  vendor_id           uuid        NOT NULL REFERENCES vendors (id),
  provider_dispute_id text        NOT NULL UNIQUE,
  currency            text        NOT NULL,
  -- What the buyer's bank claimed, and what we set aside (less, if part of the
  -- order had already been refunded or disputed).
  claimed_amount      bigint      NOT NULL CHECK (claimed_amount > 0),
  amount              bigint      NOT NULL CHECK (amount > 0),
  -- Where the money came from: the order's escrow, the vendor's pending share
  -- (the payout hold hadn't released), or after release, their available balance.
  stage               text        NOT NULL CHECK (stage IN ('escrow', 'pending', 'available')),
  vendor_part         bigint      NOT NULL DEFAULT 0 CHECK (vendor_part >= 0),
  commission_part     bigint      NOT NULL DEFAULT 0 CHECK (commission_part >= 0),
  vat_part            bigint      NOT NULL DEFAULT 0 CHECK (vat_part >= 0),
  -- The part of vendor_part that the vendor's available balance couldn't cover.
  debt                bigint      NOT NULL DEFAULT 0 CHECK (debt >= 0),
  status              text        NOT NULL CHECK (status IN ('open', 'won', 'lost')),
  reason              text,
  provider_status     text        NOT NULL,
  due_at              timestamptz,
  -- The vendor's side of the story, for staff to send on.
  evidence            jsonb,
  evidence_by         text,
  evidence_at         timestamptz,
  -- Staff's answer to Paystack.
  response            text        CHECK (response IN ('accepted', 'contested')),
  responded_by        text,
  responded_at        timestamptz,
  hold_journal_id     uuid        NOT NULL,
  close_journal_id    uuid,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  resolved_at         timestamptz,
  CONSTRAINT dispute_amount CHECK (amount <= claimed_amount),
  CONSTRAINT dispute_split CHECK (
    (stage = 'escrow' AND vendor_part = 0 AND commission_part = 0 AND vat_part = 0 AND debt = 0)
    OR (stage <> 'escrow' AND vendor_part + commission_part + vat_part = amount)),
  CONSTRAINT dispute_debt CHECK (debt <= vendor_part AND (stage = 'available' OR debt = 0)),
  CONSTRAINT dispute_resolved CHECK ((status = 'open') = (resolved_at IS NULL)),
  CONSTRAINT dispute_response CHECK ((response IS NULL) = (responded_at IS NULL))
);
-- One dispute at a time per order: the hold and escrow arithmetic assumes it.
CREATE UNIQUE INDEX disputes_one_open_per_order ON disputes (order_id) WHERE status = 'open';
CREATE INDEX disputes_tenant ON disputes (tenant_id, created_at DESC);
CREATE INDEX disputes_vendor ON disputes (vendor_id, created_at DESC);

INSERT INTO status_transitions_allowed (entity, from_status, to_status) VALUES
  ('dispute', NULL, 'open'),
  ('dispute', 'open', 'won'),
  ('dispute', 'open', 'lost');
CREATE TRIGGER disputes_status_machine BEFORE INSERT OR UPDATE OF status ON disputes
  FOR EACH ROW EXECUTE FUNCTION enforce_status_transition('dispute');

GRANT SELECT, INSERT, UPDATE ON disputes TO ledger_tenant;
ALTER TABLE disputes ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON disputes TO ledger_tenant
  USING (tenant_id = current_setting('app.tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);

-- Paystack's dispute events (charge.dispute.*) are about a dispute, by its id.
ALTER TABLE webhook_events DROP CONSTRAINT webhook_events_subject_kind_check;
ALTER TABLE webhook_events ADD CONSTRAINT webhook_events_subject_kind_check
  CHECK (subject_kind IN ('charge', 'transfer', 'refund', 'dispute'));

-- Webhooks about a dispute belong to the dispute's marketplace (found once the
-- first event about it has been processed and the dispute recorded).
CREATE OR REPLACE FUNCTION webhook_subject_tenant(kind text, ref text) RETURNS uuid
LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF kind = 'charge' THEN
    RETURN (SELECT tenant_id FROM orders WHERE paystack_reference = ref);
  ELSIF kind = 'transfer' AND ref ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
    RETURN (SELECT tenant_id FROM withdrawals WHERE id = ref::uuid);
  ELSIF kind = 'refund' THEN
    RETURN (SELECT tenant_id FROM refunds WHERE provider_refund_id = ref);
  ELSIF kind = 'dispute' THEN
    RETURN (SELECT tenant_id FROM disputes WHERE provider_dispute_id = ref);
  END IF;
  RETURN NULL;
END $$;

-- ---- Settlement reconciliation ------------------------------------------------------
--
-- Three records of the same money, checked against each other:
--   our ledger       charges captured, refunds and chargebacks paid out
--   Paystack         settlements: what it paid to the bank, line by line
--   the bank         the statement: what actually arrived
-- A settlement moves its amount from system:paystack_balance to
-- system:settlements_in_transit; the matching bank deposit moves it on to
-- system:bank. Money stuck in transit, or a line the ledger disagrees with,
-- is a break for a person to look at.

CREATE TABLE settlements (
  id                     uuid        PRIMARY KEY,
  tenant_id              uuid        NOT NULL REFERENCES tenants (id),
  provider               text        NOT NULL,
  provider_settlement_id text        NOT NULL,
  currency               text        NOT NULL,
  settled_on             date        NOT NULL,
  -- What the bank should receive: charges less fees, refunds and chargebacks.
  amount                 bigint      NOT NULL CHECK (amount > 0),
  gross                  bigint      NOT NULL CHECK (gross >= 0),
  fees                   bigint      NOT NULL CHECK (fees >= 0),
  deductions             bigint      NOT NULL CHECK (deductions >= 0),
  status                 text        NOT NULL CHECK (status IN ('in_transit', 'deposited')),
  -- Lines our ledger disagrees with (0: every line matched).
  breaks                 integer     NOT NULL DEFAULT 0 CHECK (breaks >= 0),
  journal_id             uuid        NOT NULL,
  bank_line_id           uuid,
  deposit_journal_id     uuid,
  created_at             timestamptz NOT NULL DEFAULT now(),
  deposited_at           timestamptz,
  UNIQUE (provider, provider_settlement_id),
  CONSTRAINT settlement_deposit CHECK ((status = 'deposited') = (bank_line_id IS NOT NULL AND deposit_journal_id IS NOT NULL))
);
CREATE INDEX settlements_tenant ON settlements (tenant_id, settled_on DESC);

INSERT INTO status_transitions_allowed (entity, from_status, to_status) VALUES
  ('settlement', NULL, 'in_transit'),
  ('settlement', 'in_transit', 'deposited');
CREATE TRIGGER settlements_status_machine BEFORE INSERT OR UPDATE OF status ON settlements
  FOR EACH ROW EXECUTE FUNCTION enforce_status_transition('settlement');

CREATE TABLE settlement_lines (
  id            bigserial   PRIMARY KEY,
  tenant_id     uuid        NOT NULL REFERENCES tenants (id),
  settlement_id uuid        NOT NULL REFERENCES settlements (id),
  kind          text        NOT NULL CHECK (kind IN ('charge', 'refund', 'chargeback')),
  -- A charge's reference, a refund's or a dispute's provider id.
  reference     text        NOT NULL,
  amount        bigint      NOT NULL CHECK (amount >= 0),
  fees          bigint      NOT NULL DEFAULT 0 CHECK (fees >= 0),
  -- What our ledger says about it.
  result        text        NOT NULL CHECK (result IN ('matched', 'unknown', 'mismatch', 'duplicate')),
  details       jsonb       NOT NULL DEFAULT '{}'
);
CREATE INDEX settlement_lines_settlement ON settlement_lines (settlement_id);
CREATE INDEX settlement_lines_reference ON settlement_lines (tenant_id, kind, reference);

CREATE TABLE bank_statement_imports (
  id          uuid        PRIMARY KEY,
  tenant_id   uuid        NOT NULL REFERENCES tenants (id),
  currency    text        NOT NULL,
  file_name   text,
  -- The days the statement covers: a settlement due in that window with no
  -- deposit is missing, not just not yet seen.
  period_from date        NOT NULL,
  period_to   date        NOT NULL,
  lines       integer     NOT NULL,
  new_lines   integer     NOT NULL,
  imported_by text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (period_from <= period_to)
);
CREATE INDEX bank_statement_imports_tenant ON bank_statement_imports (tenant_id, currency, period_to);

CREATE TABLE bank_statement_lines (
  id            uuid        PRIMARY KEY,
  tenant_id     uuid        NOT NULL REFERENCES tenants (id),
  import_id     uuid        NOT NULL REFERENCES bank_statement_imports (id),
  currency      text        NOT NULL,
  posted_on     date        NOT NULL,
  narration     text        NOT NULL,
  -- Money in is positive, money out negative.
  amount        bigint      NOT NULL CHECK (amount <> 0),
  balance       bigint,
  -- The same line in an overlapping statement imports once.
  fingerprint   text        NOT NULL,
  settlement_id uuid        UNIQUE REFERENCES settlements (id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, fingerprint)
);
CREATE INDEX bank_statement_lines_unmatched ON bank_statement_lines (tenant_id, currency, amount)
  WHERE settlement_id IS NULL AND amount > 0;

ALTER TABLE settlements ADD CONSTRAINT settlement_bank_line FOREIGN KEY (bank_line_id) REFERENCES bank_statement_lines (id);

GRANT SELECT, INSERT, UPDATE ON settlements, bank_statement_imports, bank_statement_lines TO ledger_tenant;
GRANT SELECT, INSERT ON settlement_lines TO ledger_tenant;
GRANT USAGE ON SEQUENCE settlement_lines_id_seq TO ledger_tenant;
ALTER TABLE settlements ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON settlements TO ledger_tenant
  USING (tenant_id = current_setting('app.tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
ALTER TABLE settlement_lines ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON settlement_lines TO ledger_tenant
  USING (tenant_id = current_setting('app.tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
ALTER TABLE bank_statement_imports ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bank_statement_imports TO ledger_tenant
  USING (tenant_id = current_setting('app.tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
ALTER TABLE bank_statement_lines ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bank_statement_lines TO ledger_tenant
  USING (tenant_id = current_setting('app.tenant_id')::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
