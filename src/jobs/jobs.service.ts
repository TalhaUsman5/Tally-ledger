import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import { type Alerts, ALERTS } from '../common/alerts.js';
import { runWithContext } from '../common/context.js';
import { type AppConfig, CONFIG } from '../config.js';
import { Database } from '../db/database.js';
import { AutoPayoutsService } from '../marketplace/auto-payouts.service.js';
import { PayoutsService } from '../marketplace/payouts.service.js';
import { ApprovalsService } from '../marketplace/approvals.service.js';
import { RefundsService } from '../marketplace/refunds.service.js';
import { SettlementsService } from '../marketplace/settlements.service.js';
import { WithdrawalsService } from '../marketplace/withdrawals.service.js';
import { NotificationsService, type OutboxRow } from '../notifications/notifications.service.js';
import { ReconService } from '../recon/recon.service.js';
import { WebhooksService } from '../webhooks/webhooks.service.js';

export interface JobStatus {
  everyMs: number;
  lastStartedAt: string | null;
  lastSucceededAt: string | null;
  lastFailedAt: string | null;
  lastError: string | null;
}

const WEBHOOK_BATCH = 25;
const OUTBOX_BATCH = 100;
/** How long one run may keep draining before it yields to the next tick. */
const DRAIN_BUDGET_MS = 5_000;

/**
 * Runs a batch job again while it keeps coming back full, so a backlog clears
 * at the speed of the work, not one batch per tick. Before this, the inbox took
 * 25 events a second however many were waiting: the load test (load/checkout.js)
 * found checkouts above that rate never caught up.
 */
export async function drain(batch: () => Promise<number>, size: number, budgetMs = DRAIN_BUDGET_MS): Promise<number> {
  const until = Date.now() + budgetMs;
  let total = 0;
  for (;;) {
    const n = await batch();
    total += n;
    if (n < size || Date.now() >= until) return total;
  }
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
  private readonly tracer = trace.getTracer('ledger-jobs');
  /** Tenants whose books failed the last reconciliation, so each failure alerts once. */
  private readonly unreconciled = new Set<string>();

  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(Database) private readonly db: Database,
    @Inject(WebhooksService) private readonly webhooks: WebhooksService,
    @Inject(PayoutsService) private readonly payouts: PayoutsService,
    @Inject(WithdrawalsService) private readonly withdrawals: WithdrawalsService,
    @Inject(AutoPayoutsService) private readonly autoPayouts: AutoPayoutsService,
    @Inject(RefundsService) private readonly refunds: RefundsService,
    @Inject(SettlementsService) private readonly settlements: SettlementsService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(ReconService) private readonly recon: ReconService,
    @Inject(ApprovalsService) private readonly approvals: ApprovalsService,
    @Inject(ALERTS) private readonly alerts: Alerts,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.jobsEnabled) this.start();
  }

  /** Starts the timers. Idempotent: the worker calls it whatever JOBS_ENABLED says. */
  start(): void {
    if (this.timers.length) return;
    this.every('webhooks', 1_000, () => drain(() => this.webhooks.processBatch(WEBHOOK_BATCH), WEBHOOK_BATCH));
    this.every('outbox', 1_000, () => drain(() => this.relayOutbox(OUTBOX_BATCH), OUTBOX_BATCH));
    this.every('payouts', 30_000, () => this.payouts.releaseDue());
    this.every('withdrawals', 15_000, () => this.withdrawals.resolveStale());
    this.every('auto-payouts', 60_000, () => this.autoPayouts.runDue());
    this.every('refunds', 30_000, () => this.refunds.resolveStale());
    this.every('push', 2_000, () => this.notifications.sendPending());
    this.every('push-receipts', 5 * 60_000, () => this.notifications.checkReceipts());
    this.every('approvals', 5 * 60_000, () => this.approvals.expireDue());
    // Paystack settles once a day; hourly picks each one up soon after.
    this.every('settlements', 60 * 60_000, () => this.settlements.sync());
    if (this.config.reconIntervalMinutes > 0) this.every('reconcile', this.config.reconIntervalMinutes * 60_000, () => this.reconcile());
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
      webhooks: await drain(() => this.webhooks.processBatch(WEBHOOK_BATCH), WEBHOOK_BATCH),
      payoutsReleased: await this.payouts.releaseDue({ now: opts.now }),
      withdrawalsChecked: await this.withdrawals.resolveStale(),
      refundsChecked: await this.refunds.resolveStale(),
      outboxRelayed: await drain(() => this.relayOutbox(OUTBOX_BATCH), OUTBOX_BATCH),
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

  /**
   * Reconciles every tenant's books (or the given ones) and raises an alert when
   * a tenant's books stop agreeing, and again when they agree once more. Logged
   * on every failing run; alerted only on the change, so a standing break pages
   * once instead of every few hours.
   */
  async reconcile(opts: { tenantIds?: string[] } = {}): Promise<{ checked: number; failing: string[] }> {
    const tenantIds =
      opts.tenantIds ?? (await this.db.sql.many<{ id: string }>(`SELECT id FROM tenants ORDER BY created_at`)).map((t) => t.id);
    const failing: string[] = [];
    for (const tenantId of tenantIds) {
      const report = await this.recon.run(tenantId);
      const broken = report.checks.filter((c) => !c.ok);
      if (broken.length) {
        failing.push(tenantId);
        this.logger.error({ msg: 'reconciliation failed', tenantId, checks: broken.map((c) => c.name), breaks: broken.reduce((n, c) => n + c.breaks.length, 0) });
        if (!this.unreconciled.has(tenantId)) {
          this.unreconciled.add(tenantId);
          await this.alerts.send({
            name: 'reconciliation_failed',
            severity: 'critical',
            summary: `Reconciliation failed for tenant ${tenantId}: ${broken.map((c) => c.name).join(', ')}`,
            details: { tenantId, checks: broken.map((c) => ({ name: c.name, breaks: c.breaks.length })) },
          });
        }
      } else if (this.unreconciled.delete(tenantId)) {
        await this.alerts.send({ name: 'reconciliation_failed', severity: 'resolved', summary: `Reconciliation passes again for tenant ${tenantId}`, details: { tenantId } });
      }
    }
    return { checked: tenantIds.length, failing };
  }

  private every(name: string, ms: number, job: () => Promise<unknown>): void {
    const status: JobStatus = { everyMs: ms, lastStartedAt: null, lastSucceededAt: null, lastFailedAt: null, lastError: null };
    this.statuses.set(name, status);
    this.timers.push(
      setInterval(() => {
        if (this.running.has(name)) return; // never overlap with ourselves
        this.running.add(name);
        status.lastStartedAt = new Date().toISOString();
        // Each run gets an id on its log lines and its own trace (a root span with
        // the run's SQL and Paystack calls under it, when tracing is on).
        void runWithContext({ job: name, runId: randomUUID() }, () =>
          this.tracer.startActiveSpan(`job ${name}`, async (span) => {
            try {
              await job();
              status.lastSucceededAt = new Date().toISOString();
            } catch (err) {
              status.lastFailedAt = new Date().toISOString();
              status.lastError = (err as Error).message;
              span.recordException(err as Error);
              span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
              this.logger.error({ msg: `job ${name} failed: ${(err as Error).message}`, stack: (err as Error).stack });
            } finally {
              span.end();
              this.running.delete(name);
            }
          }),
        );
      }, ms),
    );
  }
}
