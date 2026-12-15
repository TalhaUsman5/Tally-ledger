import { Inject, Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { type Alerts, ALERTS } from '../common/alerts.js';
import { AppError, Errors } from '../common/errors.js';
import { Database } from '../db/database.js';
import { OrdersService } from '../marketplace/orders.service.js';
import { DisputesService } from '../marketplace/disputes.service.js';
import { RefundsService } from '../marketplace/refunds.service.js';
import { WithdrawalsService } from '../marketplace/withdrawals.service.js';
import { InvalidWebhookError, PAYMENT_PROVIDER, type PaymentProvider, type SubjectKind } from '../payments/provider.js';
import { recordReconException } from '../recon/exceptions.js';

export interface WebhookEventRow {
  id: bigint;
  provider: string;
  event_type: string;
  subject_kind: SubjectKind | null;
  subject_ref: string | null;
  tenant_id: string | null;
  attempts: number;
  received_at: Date;
  processed_at: Date | null;
  dead_at: Date | null;
  last_error: string | null;
}

export type WebhookState = 'pending' | 'processed' | 'dead';

/** After this many failed attempts an event is a dead letter: it waits for a person. */
export const MAX_WEBHOOK_ATTEMPTS = 12;

const COLUMNS = `id, provider, event_type, subject_kind, subject_ref, tenant_id, attempts, received_at, processed_at, dead_at, last_error`;

/**
 * Inbound provider webhooks, in two halves:
 *  - ingest(): the provider adapter checks the signature and says what the
 *    event is about; the event is stored (deduplicated) and the HTTP handler
 *    returns. It does nothing slow, so the provider gets its 200 quickly and
 *    doesn't redeliver because we timed out.
 *  - processBatch(): a worker claims stored events with a lease (SKIP LOCKED)
 *    and applies them. Each handler re-verifies with the provider's API and is
 *    idempotent, so a redelivery or a retry after a crash is harmless. Failures
 *    back off exponentially; after MAX_WEBHOOK_ATTEMPTS the event is dead,
 *    staff are alerted, and replay() puts it back in the queue.
 */
@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    @Inject(OrdersService) private readonly orders: OrdersService,
    @Inject(WithdrawalsService) private readonly withdrawals: WithdrawalsService,
    @Inject(RefundsService) private readonly refunds: RefundsService,
    @Inject(DisputesService) private readonly disputes: DisputesService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ALERTS) private readonly alerts: Alerts,
  ) {}

  async ingest(
    providerName: string,
    rawBody: Buffer | undefined,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<{ duplicate: boolean }> {
    if (providerName !== this.provider.name) throw Errors.notFound('Webhook endpoint');
    if (!rawBody) throw new AppError(401, 'invalid_signature', 'Webhook signature verification failed');
    let event;
    try {
      event = this.provider.parseWebhook(rawBody, headers);
    } catch (err) {
      if (err instanceof InvalidWebhookError) {
        throw new AppError(err.reason === 'invalid_signature' ? 401 : 400, err.reason, err.message);
      }
      throw err;
    }
    const inserted = await this.db.sql.exec(
      `INSERT INTO webhook_events (provider, dedupe_key, event_type, subject_kind, subject_ref, payload)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (provider, dedupe_key) DO NOTHING`,
      [this.provider.name, event.dedupeKey, event.type, event.subject?.kind ?? null, event.subject?.reference ?? null, event.payload],
    );
    return { duplicate: inserted === 0 };
  }

  async processBatch(limit = 25): Promise<number> {
    const events = await this.db.sql.many<WebhookEventRow>(
      `UPDATE webhook_events SET attempts = attempts + 1, locked_until = now() + interval '60 seconds'
       WHERE id IN (
         SELECT id FROM webhook_events
         WHERE processed_at IS NULL AND dead_at IS NULL AND (locked_until IS NULL OR locked_until < now())
         ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING ${COLUMNS}`,
      [limit],
    );
    for (const event of events) {
      try {
        await this.dispatch(event);
        await this.db.sql.exec(
          `UPDATE webhook_events SET processed_at = now(), last_error = NULL,
             tenant_id = COALESCE(tenant_id, webhook_subject_tenant(subject_kind, subject_ref))
           WHERE id = $1`,
          [event.id],
        );
      } catch (err) {
        await this.recordFailure(event, (err as Error).message);
      }
    }
    return events.length;
  }

  /** The tenant's own events, newest first. */
  async list(tenantId: string, opts: { state?: WebhookState; limit?: number } = {}): Promise<WebhookEventRow[]> {
    const where =
      opts.state === 'dead'
        ? 'AND dead_at IS NOT NULL'
        : opts.state === 'processed'
          ? 'AND processed_at IS NOT NULL'
          : opts.state === 'pending'
            ? 'AND processed_at IS NULL AND dead_at IS NULL'
            : '';
    return this.db.tenant(tenantId).many<WebhookEventRow>(
      `SELECT ${COLUMNS} FROM webhook_events WHERE tenant_id = $1 ${where} ORDER BY id DESC LIMIT $2`,
      [tenantId, Math.min(Math.max(opts.limit ?? 50, 1), 200)],
    );
  }

  /**
   * Puts a dead event back in the queue with a fresh set of attempts, for when
   * whatever made it fail has been fixed. Safe because every handler is
   * idempotent and re-verifies with the provider.
   */
  async replay(tenantId: string, userId: string, id: string): Promise<WebhookEventRow> {
    if (!/^\d{1,18}$/.test(id)) throw Errors.notFound('Webhook event');
    return this.db.tx(async (sql) => {
      const event = await sql.maybeOne<WebhookEventRow>(`SELECT ${COLUMNS} FROM webhook_events WHERE id = $1 FOR UPDATE`, [id]);
      if (!event) throw Errors.notFound('Webhook event');
      if (!event.dead_at) throw Errors.invalidState('webhook_not_dead', 'Only an event that has been given up on can be replayed');
      const row = await sql.one<WebhookEventRow>(
        `UPDATE webhook_events SET dead_at = NULL, attempts = 0, locked_until = NULL WHERE id = $1 RETURNING ${COLUMNS}`,
        [id],
      );
      await sql.exec(
        `UPDATE recon_exceptions SET status = 'resolved' WHERE kind = 'webhook_dead_letter' AND reference = $1 AND status = 'open'`,
        [deadLetterRef(event.id)],
      );
      await this.audit.record(sql, {
        tenantId,
        actor: `user:${userId}`,
        action: 'webhook.replayed',
        target: { type: 'webhook_event', id: String(event.id) },
        details: { type: event.event_type, attempts: event.attempts, lastError: event.last_error },
      });
      return row;
    }, { tenantId });
  }

  private async recordFailure(event: WebhookEventRow, message: string): Promise<void> {
    const dead = event.attempts >= MAX_WEBHOOK_ATTEMPTS;
    this.logger.warn(`webhook ${event.id} (${event.event_type}) attempt ${event.attempts} failed${dead ? ', giving up' : ''}: ${message}`);
    // Exponential backoff via the lease: 2^attempts seconds, capped at an hour.
    const row = await this.db.tx(async (sql) => {
      const updated = await sql.one<WebhookEventRow>(
        `UPDATE webhook_events SET last_error = $2,
           tenant_id = COALESCE(tenant_id, webhook_subject_tenant(subject_kind, subject_ref)),
           dead_at = CASE WHEN $3::boolean THEN now() END,
           locked_until = CASE WHEN $3::boolean THEN NULL ELSE now() + make_interval(secs => LEAST(power(2, attempts), 3600)) END
         WHERE id = $1 RETURNING ${COLUMNS}`,
        [event.id, message, dead],
      );
      if (dead) {
        await recordReconException(sql, {
          tenantId: updated.tenant_id,
          kind: 'webhook_dead_letter',
          reference: deadLetterRef(event.id),
          details: { type: event.event_type, subject: event.subject_kind, reference: event.subject_ref, lastError: message },
        });
      }
      return updated;
    });
    if (dead) {
      await this.alerts.send({
        name: 'webhook_dead_letter',
        severity: 'warning',
        summary: `Gave up on ${this.provider.name} webhook ${event.id} (${event.event_type}) after ${event.attempts} attempts`,
        details: { webhookId: String(event.id), tenantId: row.tenant_id, subject: event.subject_kind, reference: event.subject_ref, lastError: message },
      });
    }
  }

  private async dispatch(event: WebhookEventRow): Promise<void> {
    const ref = event.subject_ref;
    if (!ref) return; // not an event we act on
    switch (event.subject_kind) {
      case 'charge':
        return this.orders.syncCharge(ref);
      case 'transfer':
        await this.withdrawals.syncFromProvider(ref);
        return;
      case 'refund':
        await this.refunds.syncByProviderId(ref);
        return;
      case 'dispute':
        return this.disputes.syncFromProvider(ref);
      default:
        return;
    }
  }
}

const deadLetterRef = (id: bigint | string) => `webhook:${String(id)}`;
