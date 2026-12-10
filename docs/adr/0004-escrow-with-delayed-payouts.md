# 0004. Escrow per order, payouts released after the refund window

**Status:** Accepted

## Context
A marketplace collects buyer money and owes most of it to the vendor. If the
vendor can withdraw immediately and the buyer then gets a refund, the
marketplace is out of pocket and has to chase the vendor.

## Decision
A settled charge lands in escrow. On fulfilment the vendor's share moves to the
vendor's **pending** account, with a per-order payout hold carrying `release_at`
(refund window, 7 days by default). A job moves due holds to **available**, which
is the only balance a withdrawal can draw from. Refunds inside the window come
out of pending and commission proportionally. A refund after the payout is
refused: recovering money from a vendor is a business decision (debt, offset
against future sales), not something the ledger should invent.

## Consequences
- The platform never pays out money it may have to return.
- Vendors wait for their money; the app makes the wait visible (countdowns,
  "why the wait?").
- Disputes and chargebacks after payout are out of scope and listed as future work.
