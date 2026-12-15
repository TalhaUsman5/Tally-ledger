import { Inject, Injectable } from '@nestjs/common';
import { Errors } from '../common/errors.js';
import { Database } from '../db/database.js';
import type { Entity, TransitionRow } from './state-machines.js';

const LABEL: Record<Entity, string> = { order: 'Order', payout_hold: 'Payout hold', refund: 'Refund', withdrawal: 'Withdrawal', approval_request: 'Approval', dispute: 'Dispute', settlement: 'Settlement' };

/** Reads the status log the database keeps (status_transitions, written by trigger). */
@Injectable()
export class StatusHistoryService {
  constructor(@Inject(Database) private readonly db: Database) {}

  /**
   * Every status a record has had, oldest first. Scoped to the tenant, and to
   * one vendor when vendorId is given (that vendor's withdrawals only).
   */
  async history(tenantId: string, entity: Entity, id: string, opts: { vendorId?: string } = {}): Promise<TransitionRow[]> {
    if (opts.vendorId) {
      if (entity !== 'withdrawal') throw Errors.notFound(LABEL[entity]);
      const mine = await this.db.tenant(tenantId).maybeOne(`SELECT 1 FROM withdrawals WHERE id = $1 AND tenant_id = $2 AND vendor_id = $3`, [id, tenantId, opts.vendorId]);
      if (!mine) throw Errors.notFound(LABEL[entity]);
    }
    const rows = await this.db.tenant(tenantId).many<TransitionRow>(
      `SELECT from_status, to_status, reason, context, at FROM status_transitions
       WHERE tenant_id = $1 AND entity = $2 AND entity_id = $3 ORDER BY id`,
      [tenantId, entity, id],
    );
    if (!rows.length) throw Errors.notFound(LABEL[entity]);
    return rows;
  }
}
