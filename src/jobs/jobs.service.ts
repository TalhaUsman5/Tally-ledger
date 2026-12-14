import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { type AppConfig, CONFIG } from '../config.js';
import { Database } from '../db/database.js';
import { PayoutsService } from '../marketplace/payouts.service.js';
import { RefundsService } from '../marketplace/refunds.service.js';
import { WithdrawalsService } from '../marketplace/withdrawals.service.js';
import { NotificationsService, type OutboxRow } from '../notifications/notifications.service.js';
import { WebhooksService } from '../webhooks/webhooks.service.js';

export interface JobStatus {
  everyMs: number;
  lastStartedAt: string | null;
  lastSucceededAt: string | null;
  lastFailedAt: string | null;
  lastError: string | null;
}

/**
 * Background jobs. They run in the worker process (worker.ts), or inside the API
 * when JOBS_ENABLED=true (the default, for one-instance hosts such as a free tier).
 * Every job claims work with FOR UPDATE SKIP LOCKED or a lease, so several
 * processes can run them at once: they share the queue instead of doing the same
 * work twice. A larger deployment would move these onto a queue (BullMQ on Redis)
 * without changing the jobs themselves.
 */
@Injectable()
export class JobsService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(JobsService.name);
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly running = new Set<string>();
  private readonly statuses = new Map<string, JobStatus>();

  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(Database) private readonly db: Database,
    @Inject(WebhooksService) private readonly webhooks: WebhooksService,
    @Inject(PayoutsService) private readonly payouts: PayoutsService,
    @Inject(WithdrawalsService) private readonly withdrawals: WithdrawalsService,
    @Inject(RefundsService) private readonly refunds: RefundsService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.jobsEnabled) this.start();
  }

  /** Starts the timers. Idempotent: the worker calls it whatever JOBS_ENABLED says. */
  start(): void {
    if (this.timers.length) return;
    this.every('webhooks', 1_000, () => this.webhooks.processBatch());
    this.every('outbox', 1_000, () => this.relayOutbox());
    this.every('payouts', 30_000, () => this.payouts.releaseDue());
    this.every('withdrawals', 15_000, () => this.withdrawals.resolveStale());
    this.every('refunds', 30_000, () => this.refunds.resolveStale());
    this.every('push', 2_000, () => this.notifications.sendPending());
    this.every('push-receipts', 5 * 60_000, () => this.notifications.checkReceipts());
    this.logger.log('background jobs started');
  }

  onApplicationShutdown(): void {
    this.timers.forEach(clearInterval);
    this.timers.length = 0;
  }

  /** When each job last ran and how it went; the worker serves this on /health. */
  status(): Record<string, JobStatus> {
    return Object.fromEntries(this.statuses);
  }

  /** Runs every job once. Used by tests and the /dev endpoints. */
  async runAllOnce(opts: { now?: Date } = {}) {
    return {
      webhooks: await this.webhooks.processBatch(),
      payoutsReleased: await this.payouts.releaseDue({ now: opts.now }),
      withdrawalsChecked: await this.withdrawals.resolveStale(),
      refundsChecked: await this.refunds.resolveStale(),
      outboxRelayed: await this.relayOutbox(),
      pushesSent: await this.notifications.sendPending(),
    };
  }

  /**
   * Publishes outbox rows. Today the one consumer is in-process: vendor
   * notifications, written in this same transaction. A message broker would
   * slot in here. Delivery is at-least-once, so consumers dedupe on the
   * outbox id (notifications has UNIQUE (outbox_id, user_id)).
   */
  async relayOutbox(limit = 100): Promise<number> {
    return this.db.tx(async (sql) => {
      const rows = await sql.many<OutboxRow>(
        `SELECT id, tenant_id, topic, payload FROM outbox WHERE published_at IS NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [limit],
      );
      for (const row of rows) {
        this.logger.debug(`outbox ${row.id} ${row.topic} ${JSON.stringify(row.payload)}`);
        await this.notifications.fromOutbox(sql, row);
      }
      if (rows.length) {
        await sql.exec(`UPDATE outbox SET published_at = now() WHERE id = ANY($1::bigint[])`, [rows.map((r) => r.id.toString())]);
      }
      return rows.length;
    });
  }

  private every(name: string, ms: number, job: () => Promise<unknown>): void {
    const status: JobStatus = { everyMs: ms, lastStartedAt: null, lastSucceededAt: null, lastFailedAt: null, lastError: null };
    this.statuses.set(name, status);
    this.timers.push(
      setInterval(() => {
        if (this.running.has(name)) return; // never overlap with ourselves
        this.running.add(name);
        status.lastStartedAt = new Date().toISOString();
        job()
          .then(() => {
            status.lastSucceededAt = new Date().toISOString();
          })
          .catch((err: Error) => {
            status.lastFailedAt = new Date().toISOString();
            status.lastError = err.message;
            this.logger.error(`job ${name} failed: ${err.message}`);
          })
          .finally(() => this.running.delete(name));
      }, ms),
    );
  }
}
