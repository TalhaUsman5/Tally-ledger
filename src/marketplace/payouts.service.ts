import { Inject, Injectable, Logger } from '@nestjs/common';
import { Database } from '../db/database.js';
import { AccountsService, vendorAvailableAccount, vendorPendingAccount } from '../ledger/accounts.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import type { PayoutHoldRow } from './rows.js';

/**
 * Delayed vendor payouts: once a hold's refund window (release_at) has passed,
 * move what is left of the vendor's share from vendor:pending to
 * vendor:available, where it can be withdrawn.
 */
@Injectable()
export class PayoutsService {
  private readonly logger = new Logger(PayoutsService.name);

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(LedgerService) private readonly ledger: LedgerService,
    @Inject(AccountsService) private readonly accounts: AccountsService,
  ) {}

  /**
   * Releases due holds one per transaction. SKIP LOCKED lets several workers
   * share the queue, and makes a worker skip a hold that a refund is changing
   * right now. Holds with an in-flight refund wait for it to finish.
   */
  async releaseDue(opts: { now?: Date; limit?: number; tenantId?: string } = {}): Promise<number> {
    // The database clock decides what is due, never an API server's clock: with
    // several instances, skew between machines would release holds early or late.
    // `now` is only passed by tests and the demo fast-forward.
    const now = opts.now ?? null;
    let released = 0;
    for (let i = 0; i < (opts.limit ?? 100); i++) {
      const done = await this.db.tx(async (sql) => {
        const hold = await sql.maybeOne<PayoutHoldRow>(
          `SELECT h.* FROM payout_holds h
           WHERE h.status = 'pending' AND h.release_at <= COALESCE($1::timestamptz, now()) AND ($2::uuid IS NULL OR h.tenant_id = $2)
             AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.order_id = h.order_id
                             AND r.status IN ('pending', 'processing', 'needs_review'))
           ORDER BY h.release_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
          [now, opts.tenantId ?? null],
        );
        if (!hold) return false;
        const amount = hold.vendor_amount - hold.vendor_refunded;
        if (amount > 0n) {
          const t = hold.tenant_id;
          const pending = await this.accounts.ensure(sql, t, vendorPendingAccount(hold.vendor_id), hold.currency);
          const available = await this.accounts.ensure(sql, t, vendorAvailableAccount(hold.vendor_id), hold.currency);
          await this.ledger.post(sql, {
            tenantId: t,
            idempotencyKey: `payout_release:${hold.id}`,
            kind: 'payout_released',
            metadata: { holdId: hold.id, orderId: hold.order_id },
            lines: [
              { accountId: pending.id, amount },
              { accountId: available.id, amount: -amount },
            ],
          });
        }
        await sql.exec(`UPDATE payout_holds SET status = 'released', released_at = now() WHERE id = $1`, [hold.id]);
        return true;
      });
      if (!done) break;
      released++;
    }
    if (released) this.logger.log(`released ${released} payout hold(s)`);
    return released;
  }
}
