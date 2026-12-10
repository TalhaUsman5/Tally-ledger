import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppError } from '../common/errors.js';
import { sha256 } from '../common/hash.js';
import { type AppConfig, CONFIG } from '../config.js';
import { Database } from '../db/database.js';
import { OrdersService } from '../marketplace/orders.service.js';
import { RefundsService } from '../marketplace/refunds.service.js';
import { WithdrawalsService } from '../marketplace/withdrawals.service.js';
import { verifyPaystackSignature } from '../payments/signature.js';

interface WebhookEventRow {
  id: bigint;
  event_type: string;
  payload: { event: string; data?: Record<string, unknown> };
  attempts: number;
}

const MAX_ATTEMPTS = 12;

/**
 * Inbound Paystack webhooks, in two halves:
 *  - ingest(): verify the signature, store the event (deduplicated), return.
 *    The HTTP handler does nothing slow, so Paystack gets its 200 quickly and
 *    doesn't redeliver because we timed out.
 *  - processBatch(): a worker claims stored events with a lease (SKIP LOCKED)
 *    and applies them. Each handler re-verifies with Paystack's API and is
 *    idempotent, so a redelivery or a retry after a crash is harmless.
 */
@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(OrdersService) private readonly orders: OrdersService,
    @Inject(WithdrawalsService) private readonly withdrawals: WithdrawalsService,
    @Inject(RefundsService) private readonly refunds: RefundsService,
  ) {}

  async ingest(rawBody: Buffer | undefined, signature: string | undefined): Promise<{ duplicate: boolean }> {
    if (!rawBody || !verifyPaystackSignature(rawBody, signature, this.config.paystackSecretKey)) {
      throw new AppError(401, 'invalid_signature', 'Webhook signature verification failed');
    }
    let payload: { event?: unknown; data?: Record<string, unknown> };
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new AppError(400, 'invalid_payload', 'Webhook body is not JSON');
    }
    if (typeof payload.event !== 'string') throw new AppError(400, 'invalid_payload', 'Webhook has no event type');

    const data = payload.data ?? {};
    const identity = data.id ?? data.reference ?? sha256(rawBody).toString('hex');
    const inserted = await this.db.sql.exec(
      `INSERT INTO webhook_events (provider, dedupe_key, event_type, payload) VALUES ('paystack', $1, $2, $3)
       ON CONFLICT (provider, dedupe_key) DO NOTHING`,
      [`${payload.event}:${String(identity)}`, payload.event, payload],
    );
    return { duplicate: inserted === 0 };
  }

  async processBatch(limit = 25): Promise<number> {
    const events = await this.db.sql.many<WebhookEventRow>(
      `UPDATE webhook_events SET attempts = attempts + 1, locked_until = now() + interval '60 seconds'
       WHERE id IN (
         SELECT id FROM webhook_events
         WHERE processed_at IS NULL AND attempts < $2 AND (locked_until IS NULL OR locked_until < now())
         ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING id, event_type, payload, attempts`,
      [limit, MAX_ATTEMPTS],
    );
    for (const event of events) {
      try {
        await this.dispatch(event);
        await this.db.sql.exec(`UPDATE webhook_events SET processed_at = now(), last_error = NULL WHERE id = $1`, [event.id]);
      } catch (err) {
        const message = (err as Error).message;
        this.logger.warn(`webhook ${event.id} (${event.event_type}) attempt ${event.attempts} failed: ${message}`);
        // Exponential backoff via the lease: 2^attempts seconds, capped at an hour.
        await this.db.sql.exec(
          `UPDATE webhook_events SET last_error = $2,
             locked_until = now() + make_interval(secs => LEAST(power(2, attempts), 3600)) WHERE id = $1`,
          [event.id, message],
        );
      }
    }
    return events.length;
  }

  private async dispatch(event: WebhookEventRow): Promise<void> {
    const data = event.payload.data ?? {};
    switch (event.event_type) {
      case 'charge.success':
        return this.orders.handleChargeSuccess(String(data.reference));
      case 'transfer.success':
      case 'transfer.failed':
      case 'transfer.reversed':
        // The event name is only a hint: we apply whatever Paystack reports now,
        // so late or out-of-order deliveries can't move a transfer backwards.
        await this.withdrawals.syncFromProvider(String(data.reference));
        return;
      case 'refund.processed':
      case 'refund.failed':
      case 'refund.pending':
      case 'refund.processing':
        await this.refunds.syncByProviderId(String(data.id ?? data.refund_id ?? ''));
        return;
      default:
        return; // not an event we act on
    }
  }
}
