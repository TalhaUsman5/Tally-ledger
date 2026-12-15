-- VAT on the marketplace's commission (docs/DESIGN.md §27).
--
-- The commission is the marketplace's service to the vendor, so VAT (7.5% in
-- Nigeria) is charged on it, on top: a ₦10,000 sale at 10% pays the vendor
-- ₦10,000 − ₦1,000 commission − ₦75 VAT = ₦8,925. The VAT isn't the marketplace's
-- money: it sits in system:vat_payable until it's remitted to the tax authority.
--
-- Orders keep the rate in force when they were placed (like commission_bps), so
-- changing the rate never changes a past sale. Orders from before this have none.

ALTER TABLE tenants ADD COLUMN vat_bps integer NOT NULL DEFAULT 750
  CONSTRAINT tenant_vat_bps CHECK (vat_bps BETWEEN 0 AND 10000);
ALTER TABLE orders ADD COLUMN vat_bps integer NOT NULL DEFAULT 0
  CONSTRAINT order_vat_bps CHECK (vat_bps BETWEEN 0 AND 10000);

ALTER TABLE payout_holds
  ADD COLUMN vat_amount   bigint NOT NULL DEFAULT 0 CONSTRAINT payout_hold_vat CHECK (vat_amount >= 0),
  ADD COLUMN vat_refunded bigint NOT NULL DEFAULT 0;

-- The splits now have three parts. The old checks were unnamed: find them by what they say.
DO $$
DECLARE c text;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'payout_holds'::regclass AND contype = 'c'
      AND (pg_get_constraintdef(oid) LIKE '%(vendor_amount + commission_amount) = settled_amount%'
        OR pg_get_constraintdef(oid) LIKE '%(refunded_total - vendor_refunded)%')
  LOOP
    EXECUTE format('ALTER TABLE payout_holds DROP CONSTRAINT %I', c);
  END LOOP;
END $$;

ALTER TABLE payout_holds
  ADD CONSTRAINT payout_hold_split CHECK (vendor_amount + commission_amount + vat_amount = settled_amount),
  -- What's been refunded from the marketplace's side (commission and VAT) never exceeds it.
  ADD CONSTRAINT payout_hold_platform_refunded
    CHECK (refunded_total - vendor_refunded BETWEEN 0 AND commission_amount + vat_amount),
  ADD CONSTRAINT payout_hold_vat_refunded
    CHECK (vat_refunded BETWEEN 0 AND vat_amount AND vat_refunded <= refunded_total - vendor_refunded);

-- A refund remembers how much of its marketplace share was VAT, so a refund that
-- fails can give exactly that back to the hold.
ALTER TABLE refunds ADD COLUMN vat_part bigint NOT NULL DEFAULT 0
  CONSTRAINT refund_vat_part CHECK (vat_part BETWEEN 0 AND fee_part);

-- All of these are written by settlement and refunds, which run as the tenant role.
-- (the tables are already granted; the new columns inherit.)
