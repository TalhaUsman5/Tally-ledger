import { Inject, Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { AppError, Errors } from '../common/errors.js';
import type { Tenant } from '../common/http.js';
import type { Currency } from '../common/money.js';
import { Database, type Sql } from '../db/database.js';
import { availableNow, KycService } from './kyc.service.js';
import { WithdrawalsService } from './withdrawals.service.js';

/** Payouts go at 09:00 Lagos time (UTC+1 all year): early in the banking day. */
export const AUTO_PAYOUT_HOUR = 9;
const TZ = 'Africa/Lagos';
/** A run still "started" after this was interrupted (a crash or deploy): finish it. */
const STALE_MINUTES = 10;
export const AUTO_PAYOUT_ACTOR = 'system:auto_payout';

export type Frequency = 'daily' | 'weekly';

export interface ScheduleRow {
  vendor_id: string;
  tenant_id: string;
  currency: Currency;
  frequency: Frequency;
  weekday: number | null;
  min_amount: bigint;
  created_by: string;
  updated_at: Date;
}

export interface PayoutRunRow {
  id: string;
  tenant_id: string;
  vendor_id: string;
  run_on: Date | string;
  currency: Currency;
  status: 'started' | 'paid' | 'skipped';
  amount: bigint | null;
  withdrawal_id: string | null;
  reason: string | null;
  created_at: Date;
  finished_at: Date | null;
}

/**
 * Automatic payouts (DESIGN §29). The vendor chooses daily or weekly and a
 * minimum; at 09:00 Lagos time the job withdraws the available balance, capped
 * by what the verification level allows right now, through WithdrawalsService:
 * the bank-change hold, the limits, the balance check and the provider path are
 * exactly those of a manual withdrawal.
 */
@Injectable()
export class AutoPayoutsService {
  private readonly logger = new Logger(AutoPayoutsService.name);

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(WithdrawalsService)
    private readonly withdrawals: WithdrawalsService,
    @Inject(KycService) private readonly kyc: KycService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async state(tenantId: string, vendorId: string, now = new Date()) {
    const sql = this.db.tenant(tenantId);
    const schedule = await sql.maybeOne<ScheduleRow>(`SELECT * FROM payout_schedules WHERE vendor_id = $1 AND tenant_id = $2`, [vendorId, tenantId]);
    const runs = await sql.many<PayoutRunRow>(`SELECT * FROM payout_runs WHERE vendor_id = $1 AND tenant_id = $2 ORDER BY run_on DESC LIMIT 10`, [
      vendorId,
      tenantId,
    ]);
    const lastRunOn = runs[0] ? dateOnly(runs[0].run_on) : null;
    return {
      schedule: schedule ? scheduleView(schedule) : null,
      nextRunAt: schedule ? nextRunAt({ ...schedule, updatedAt: schedule.updated_at }, now, lastRunOn).toISOString() : null,
      runs: runs.map(runView),
    };
  }

  /** Turns automatic payouts on or changes them. `authorize` spends the step-up grant in the same transaction. */
  async set(
    tenantId: string,
    vendorId: string,
    input: {
      currency: Currency;
      frequency: Frequency;
      weekday: number | null;
      minAmount: bigint;
    },
    actor: string,
    authorize: (sql: Sql) => Promise<void>,
  ) {
    if (input.frequency === 'weekly' && input.weekday === null) throw Errors.validation('Choose a weekday for weekly payouts');
    const weekday = input.frequency === 'weekly' ? input.weekday : null;
    await this.db.tx(
      async (sql) => {
        await authorize(sql);
        const v = await sql.maybeOne<{ kyc_tier: number }>(`SELECT kyc_tier FROM vendors WHERE id = $1 AND tenant_id = $2 FOR NO KEY UPDATE`, [
          vendorId,
          tenantId,
        ]);
        if (!v) throw Errors.notFound('Vendor');
        if (v.kyc_tier < 1) throw new AppError(422, 'kyc_required', 'Verify your identity (level 1) before turning on automatic payouts');
        const account = await sql.maybeOne(`SELECT 1 FROM payout_accounts WHERE vendor_id = $1 AND status = 'active'`, [vendorId]);
        if (!account) throw new AppError(422, 'missing_payout_destination', 'Add a bank account for payouts first');
        const before = await sql.maybeOne<ScheduleRow>(`SELECT * FROM payout_schedules WHERE vendor_id = $1`, [vendorId]);
        await sql.exec(
          `INSERT INTO payout_schedules (vendor_id, tenant_id, currency, frequency, weekday, min_amount, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (vendor_id) DO UPDATE SET currency = $3, frequency = $4, weekday = $5, min_amount = $6, created_by = $7, updated_at = now()`,
          [vendorId, tenantId, input.currency, input.frequency, weekday, input.minAmount.toString(), actor],
        );
        await this.audit.record(sql, {
          tenantId,
          actor,
          action: before ? 'payout_schedule.changed' : 'payout_schedule.enabled',
          target: { type: 'vendor', id: vendorId },
          details: {
            currency: input.currency,
            frequency: input.frequency,
            weekday,
            minAmount: input.minAmount,
          },
        });
        // The schedule goes in the event as it is now: the notice is written later, when it may have changed again.
        await this.notice(sql, tenantId, vendorId, before ? 'changed' : 'enabled', undefined, {
          currency: input.currency,
          frequency: input.frequency,
          weekday,
          minAmount: input.minAmount.toString(),
        });
      },
      { tenantId },
    );
    return this.state(tenantId, vendorId);
  }

  /** Turning it off needs no code: it only stops money moving. */
  async remove(tenantId: string, vendorId: string, actor: string) {
    await this.db.tx(
      async (sql) => {
        const removed = await sql.exec(`DELETE FROM payout_schedules WHERE vendor_id = $1 AND tenant_id = $2`, [vendorId, tenantId]);
        if (!removed) return;
        await this.audit.record(sql, {
          tenantId,
          actor,
          action: 'payout_schedule.disabled',
          target: { type: 'vendor', id: vendorId },
          details: {},
        });
        await this.notice(sql, tenantId, vendorId, 'disabled');
      },
      { tenantId },
    );
    return this.state(tenantId, vendorId);
  }

  /**
   * The job: claims each schedule due today (Lagos), one at a time, by inserting
   * its payout_runs row, then pays it outside that transaction (a withdrawal calls
   * the provider). A run interrupted between the two is picked up again after
   * STALE_MINUTES; its withdrawal's idempotency key (auto:<vendor>:<day>) means a
   * retry finds the withdrawal it already made instead of paying twice.
   * `now` and `tenantId` are for tests: they run it at a chosen time for their own marketplace.
   */
  async runDue(opts: { now?: Date; limit?: number; tenantId?: string } = {}): Promise<number> {
    const now = opts.now ?? null;
    const tenantId = opts.tenantId ?? null;
    let done = 0;
    for (let i = 0; i < (opts.limit ?? 50); i++) {
      const run = (await this.claimDue(now, tenantId)) ?? (await this.claimStale(now, tenantId));
      if (!run) break;
      await this.execute(run, now);
      done++;
    }
    return done;
  }

  private claimDue(now: Date | null, tenantId: string | null): Promise<PayoutRunRow | null> {
    return this.db.tx(async (sql) => {
      const due = await sql.maybeOne<ScheduleRow & { run_on: string }>(
        `WITH clock AS (SELECT COALESCE($1::timestamptz, now()) AT TIME ZONE '${TZ}' AS local)
         SELECT s.*, (clock.local)::date::text AS run_on FROM payout_schedules s, clock
         WHERE extract(hour FROM clock.local) >= ${AUTO_PAYOUT_HOUR} AND ($2::uuid IS NULL OR s.tenant_id = $2)
           -- Set before today's 09:00: turning payouts on at 14:00 doesn't send money at 14:01.
           AND s.updated_at <= ((clock.local)::date + make_time(${AUTO_PAYOUT_HOUR}, 0, 0)) AT TIME ZONE '${TZ}'
           AND (s.frequency = 'daily' OR s.weekday = extract(isodow FROM clock.local))
           AND NOT EXISTS (SELECT 1 FROM payout_runs r WHERE r.vendor_id = s.vendor_id AND r.run_on = (clock.local)::date)
         ORDER BY s.updated_at LIMIT 1 FOR UPDATE OF s SKIP LOCKED`,
        [now, tenantId],
      );
      if (!due) return null;
      return sql.maybeOne<PayoutRunRow>(
        `INSERT INTO payout_runs (tenant_id, vendor_id, run_on, currency, status, created_at)
         VALUES ($1, $2, $3, $4, 'started', COALESCE($5::timestamptz, now()))
         ON CONFLICT (vendor_id, run_on) DO NOTHING RETURNING *`,
        [due.tenant_id, due.vendor_id, due.run_on, due.currency, now],
      );
    });
  }

  private claimStale(now: Date | null, tenantId: string | null): Promise<PayoutRunRow | null> {
    return this.db.tx((sql) =>
      sql.maybeOne<PayoutRunRow>(
        `SELECT * FROM payout_runs WHERE status = 'started'
           AND created_at < COALESCE($1::timestamptz, now()) - make_interval(mins => ${STALE_MINUTES})
           AND ($2::uuid IS NULL OR tenant_id = $2)
         ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [now, tenantId],
      ),
    );
  }

  private async execute(run: PayoutRunRow, now: Date | null): Promise<void> {
    const runOn = dateOnly(run.run_on);
    const schedule = await this.db.sql.maybeOne<ScheduleRow>(`SELECT * FROM payout_schedules WHERE vendor_id = $1`, [run.vendor_id]);
    // Turned off since it was claimed (or a stale run from an earlier day): record why, pay nothing.
    if (!schedule) return this.finish(run, { reason: 'schedule_removed' });
    const today = (await this.db.sql.one<{ d: string }>(`SELECT (COALESCE($1::timestamptz, now()) AT TIME ZONE '${TZ}')::date::text AS d`, [now])).d;
    if (runOn !== today) return this.finish(run, { reason: 'missed' });

    try {
      const amount = await this.db.tx(
        async (sql) => {
          const balance = await sql.one<{ available: bigint }>(
            `SELECT COALESCE((SELECT ab.balance FROM accounts a JOIN account_balances ab ON ab.account_id = a.id
                            WHERE a.tenant_id = $1 AND a.code = $2 AND a.currency = $3), 0)::bigint AS available`,
            [run.tenant_id, `vendor:${run.vendor_id}:available`, run.currency],
          );
          const cap = availableNow(await this.kyc.allowance(sql, run.vendor_id, run.currency));
          return balance.available < cap ? balance.available : cap;
        },
        { tenantId: run.tenant_id },
      );
      if (amount < schedule.min_amount) {
        // Level 0 shows up here as a cap of zero: say so rather than "below minimum".
        const tier = await this.db.sql.one<{ kyc_tier: number }>(`SELECT kyc_tier FROM vendors WHERE id = $1`, [run.vendor_id]);
        return this.finish(run, {
          reason: tier.kyc_tier === 0 ? 'kyc_required' : 'below_minimum',
        });
      }
      const tenant = await this.tenant(run.tenant_id);
      const w = await this.withdrawals.create(
        tenant,
        run.vendor_id,
        { currency: run.currency, amount },
        `auto:${run.vendor_id}:${runOn}`,
        AUTO_PAYOUT_ACTOR,
      );
      return this.finish(run, { withdrawalId: w.id, amount: w.amount });
    } catch (err) {
      if (err instanceof AppError && err.status < 500) return this.finish(run, { reason: err.code });
      // Anything else (database or network trouble) leaves the run "started": it's retried
      // after STALE_MINUTES with the same idempotency key, and given up at the end of the day.
      this.logger.error({
        msg: `auto payout for vendor ${run.vendor_id} failed: ${(err as Error).message}`,
        runId: run.id,
      });
    }
  }

  private async finish(run: PayoutRunRow, outcome: { reason: string } | { withdrawalId: string; amount: bigint }): Promise<void> {
    await this.db.tx(
      async (sql) => {
        if ('reason' in outcome) {
          await sql.exec(`UPDATE payout_runs SET status = 'skipped', reason = $2, finished_at = now() WHERE id = $1 AND status = 'started'`, [
            run.id,
            outcome.reason,
          ]);
          // Notifications decides which skips the vendor hears about (not a quiet day below the minimum).
          await this.notice(sql, run.tenant_id, run.vendor_id, 'skipped', outcome.reason);
        } else {
          await sql.exec(
            `UPDATE payout_runs SET status = 'paid', withdrawal_id = $2, amount = $3, finished_at = now() WHERE id = $1 AND status = 'started'`,
            [run.id, outcome.withdrawalId, outcome.amount.toString()],
          );
        }
      },
      { tenantId: run.tenant_id },
    );
  }

  private notice(
    sql: Sql,
    tenantId: string,
    vendorId: string,
    event: 'enabled' | 'changed' | 'disabled' | 'skipped',
    reason?: string,
    schedule?: {
      currency: string;
      frequency: Frequency;
      weekday: number | null;
      minAmount: string;
    },
  ) {
    return sql.exec(`INSERT INTO outbox (tenant_id, topic, payload) VALUES ($1, 'vendor.auto_payout', $2)`, [
      tenantId,
      {
        vendorId,
        event,
        ...(reason ? { reason } : {}),
        ...(schedule ? { schedule } : {}),
      },
    ]);
  }

  private async tenant(id: string): Promise<Tenant> {
    const t = await this.db.sql.one<{
      id: string;
      name: string;
      commission_bps: number;
      vat_bps: number;
      payout_hold_seconds: number;
    }>(`SELECT id, name, commission_bps, vat_bps, payout_hold_seconds FROM tenants WHERE id = $1`, [id]);
    return {
      id: t.id,
      name: t.name,
      commissionBps: t.commission_bps,
      vatBps: t.vat_bps,
      payoutHoldSeconds: t.payout_hold_seconds,
    };
  }
}

const scheduleView = (s: ScheduleRow) => ({
  currency: s.currency,
  frequency: s.frequency,
  weekday: s.weekday,
  minAmount: s.min_amount.toString(),
  updatedAt: s.updated_at.toISOString(),
});

const runView = (r: PayoutRunRow) => ({
  id: r.id,
  runOn: dateOnly(r.run_on),
  currency: r.currency,
  status: r.status,
  amount: r.amount?.toString() ?? null,
  withdrawalId: r.withdrawal_id,
  reason: r.reason,
  createdAt: r.created_at.toISOString(),
});

/** pg returns DATE as a JS Date at local midnight, or text: either way YYYY-MM-DD. */
function dateOnly(d: Date | string): string {
  if (typeof d === 'string') return d.slice(0, 10);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * When the next payout is due: the first 09:00 Lagos on a day the schedule runs,
 * that comes after the schedule was set and whose day hasn't run yet. If that
 * moment has passed (the job is running late), it's due now.
 */
export function nextRunAt(s: { frequency: Frequency; weekday: number | null; updatedAt: Date }, now: Date, lastRunOn: string | null): Date {
  const LAGOS_OFFSET_MS = 3_600_000;
  for (let i = -1; i < 9; i++) {
    const local = new Date(now.getTime() + LAGOS_OFFSET_MS + i * 86_400_000);
    const day = local.toISOString().slice(0, 10);
    const at = new Date(`${day}T${String(AUTO_PAYOUT_HOUR).padStart(2, '0')}:00:00+01:00`);
    const isoDow = local.getUTCDay() === 0 ? 7 : local.getUTCDay();
    if (s.frequency === 'weekly' && isoDow !== s.weekday) continue;
    if (at < s.updatedAt) continue;
    if (lastRunOn !== null && day <= lastRunOn) continue;
    // A missed day isn't made up the next day (the job only pays "today").
    if (at < now && day !== new Date(now.getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 10)) continue;
    return at < now ? now : at;
  }
  return now;
}
