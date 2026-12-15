import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { AppError, Errors } from '../common/errors.js';
import { type Currency, SUPPORTED_CURRENCIES } from '../common/money.js';
import { Database, type Queryable, type Sql } from '../db/database.js';
import { IDENTITY_PROVIDER, type IdentityProvider } from '../payments/identity.js';
import { normaliseName } from './payout-accounts.service.js';
import type { PayoutAccountRow } from './rows.js';

export type KycTier = 0 | 1 | 2;
export const KYC_TIERS: readonly KycTier[] = [0, 1, 2];

/** What each level means, for people. */
export const TIER_NAMES: Record<KycTier, string> = { 0: 'Not verified', 1: 'Identity verified', 2: 'Business verified' };

export interface Allowance {
  tier: KycTier;
  perWithdrawal: bigint | null;
  daily: bigint | null;
  monthly: bigint | null;
  usedDay: bigint;
  usedMonth: bigint;
}

/** The most one withdrawal could be right now: the tightest of the limits, less what's used. Nothing at level 0. */
export function availableNow(a: Allowance): bigint {
  if (a.tier === 0) return 0n;
  const left = (max: bigint | null, used: bigint) => (max === null ? 0n : max > used ? max - used : 0n);
  return [a.perWithdrawal ?? 0n, left(a.daily, a.usedDay), left(a.monthly, a.usedMonth)].reduce((m, x) => (x < m ? x : m));
}

interface AllowanceRow {
  tier: number;
  per_withdrawal: string | null;
  daily: string | null;
  monthly: string | null;
  used_day: string;
  used_month: string;
}

const big = (v: string | null) => (v === null ? null : BigInt(v));

export interface LimitInput {
  tier: 1 | 2;
  currency: Currency;
  perWithdrawal: bigint;
  daily: bigint;
  monthly: bigint;
}

/**
 * Verification levels and the withdrawal limits they bring.
 *
 * The limits are defined once, in SQL (withdrawal_allowance, migrations/012),
 * and read from there both here, to refuse with a useful message, and by a
 * trigger on withdrawals, so a code path that forgets to ask still can't go over.
 */
@Injectable()
export class KycService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(IDENTITY_PROVIDER) private readonly identity: IdentityProvider | null,
  ) {}

  async allowance(sql: Queryable, vendorId: string, currency: Currency): Promise<Allowance> {
    const r = await sql.one<AllowanceRow>(`SELECT * FROM withdrawal_allowance($1, $2, now())`, [vendorId, currency]);
    return {
      tier: r.tier as KycTier,
      perWithdrawal: big(r.per_withdrawal),
      daily: big(r.daily),
      monthly: big(r.monthly),
      usedDay: BigInt(r.used_day),
      usedMonth: BigInt(r.used_month),
    };
  }

  /**
   * Refuses a withdrawal the vendor's level doesn't allow, saying which limit
   * and how much is left. The caller holds the vendor row lock, so what's
   * "used" can't change before the withdrawal is written.
   */
  async assertCanWithdraw(sql: Sql, vendorId: string, currency: Currency, amount: bigint): Promise<void> {
    const a = await this.allowance(sql, vendorId, currency);
    if (a.tier === 0) {
      throw new AppError(422, 'kyc_required', 'Verify your identity before withdrawing.', { tier: 0 });
    }
    const checks: Array<[string, bigint | null, bigint]> = [
      ['per_withdrawal', a.perWithdrawal, 0n],
      ['daily', a.daily, a.usedDay],
      ['monthly', a.monthly, a.usedMonth],
    ];
    for (const [limit, max, used] of checks) {
      if (max === null || used + amount > max) {
        const remaining = max === null ? 0n : max - used > 0n ? max - used : 0n;
        throw new AppError(422, 'withdrawal_limit_exceeded', limitMessage(limit, a.tier), {
          tier: a.tier,
          limit,
          currency,
          max: max?.toString() ?? null,
          remaining: remaining.toString(),
        });
      }
    }
  }

  /** The vendor's level, and per currency: the limits, what's used and what's left. */
  async limits(tenantId: string, vendorId: string) {
    return this.db.tx(async (sql) => {
      const v = await sql.maybeOne<{ kyc_tier: number }>(`SELECT kyc_tier FROM vendors WHERE id = $1 AND tenant_id = $2`, [vendorId, tenantId]);
      if (!v) throw Errors.notFound('Vendor');
      const tier = v.kyc_tier as KycTier;
      const currencies = [];
      for (const currency of SUPPORTED_CURRENCIES) {
        const a = await this.allowance(sql, vendorId, currency);
        currencies.push({
          currency,
          perWithdrawal: a.perWithdrawal?.toString() ?? null,
          daily: a.daily?.toString() ?? null,
          monthly: a.monthly?.toString() ?? null,
          usedToday: a.usedDay.toString(),
          usedThisMonth: a.usedMonth.toString(),
          // The most one withdrawal could be right now.
          availableNow: availableNow(a).toString(),
        });
      }
      const lastCheck = await sql.maybeOne<{ outcome: string; created_at: Date }>(
        `SELECT outcome, created_at FROM kyc_checks WHERE vendor_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [vendorId],
      );
      return {
        kycTier: tier,
        tierName: TIER_NAMES[tier],
        identityChecksAvailable: this.identity !== null,
        lastCheck: lastCheck ? { outcome: lastCheck.outcome, at: lastCheck.created_at.toISOString() } : null,
        currencies,
      };
    }, { tenantId });
  }

  /**
   * Level 1, self-serve: the BVN's owner must be the holder of the vendor's
   * checked payout account (every part of the BVN's first and last names appears
   * in the bank's name for the account). Only the last four digits are kept.
   */
  async verifyBvn(tenantId: string, vendorId: string, bvn: string, actor: string) {
    if (!/^\d{11}$/.test(bvn)) throw Errors.validation('A BVN is 11 digits');
    if (!this.identity) {
      throw new AppError(503, 'identity_checks_unavailable', 'Identity checks aren’t available here yet. Ask your marketplace to verify you.');
    }
    const account = await this.db.tenant(tenantId).maybeOne<PayoutAccountRow>(
      `SELECT * FROM payout_accounts WHERE vendor_id = $1 AND tenant_id = $2 AND status = 'active'`,
      [vendorId, tenantId],
    );
    if (!account || account.source !== 'verified' || !account.account_name) {
      throw new AppError(422, 'checked_bank_account_required', 'Add a bank account checked with your bank first: your BVN is matched against its name.');
    }
    const person = await this.identity.lookupBvn(bvn);
    const outcome = !person ? 'not_found' : namesMatch(person, account.account_name) ? 'verified' : 'name_mismatch';
    const nameOnRecord = person ? [person.firstName, person.middleName, person.lastName].filter(Boolean).join(' ') : null;

    const tier = await this.db.tx(async (sql) => {
      const v = await sql.one<{ kyc_tier: number }>(`SELECT kyc_tier FROM vendors WHERE id = $1 FOR NO KEY UPDATE`, [vendorId]);
      await sql.exec(
        `INSERT INTO kyc_checks (tenant_id, vendor_id, kind, outcome, id_last4, name_on_record, compared_with, provider_ref, created_by)
         VALUES ($1, $2, 'bvn', $3, $4, $5, $6, $7, $8)`,
        [tenantId, vendorId, outcome, bvn.slice(-4), nameOnRecord, account.account_name, person?.reference ?? null, actor],
      );
      await this.audit.record(sql, {
        tenantId,
        actor,
        action: 'kyc.bvn_checked',
        target: { type: 'vendor', id: vendorId },
        details: { outcome, bvnLast4: bvn.slice(-4) },
      });
      if (outcome === 'verified' && v.kyc_tier < 1) await this.applyTier(sql, tenantId, vendorId, v.kyc_tier as KycTier, 1, actor, 'BVN matched the payout account');
      return Math.max(v.kyc_tier, outcome === 'verified' ? 1 : 0) as KycTier;
    }, { tenantId });

    if (outcome === 'not_found') throw new AppError(422, 'bvn_not_found', 'No one is registered with that BVN. Check the number.');
    if (outcome === 'name_mismatch') {
      throw new AppError(
        422,
        'bvn_name_mismatch',
        'The name on this BVN doesn’t match the name on your payout bank account. Use the BVN of the account holder.',
      );
    }
    return { kycTier: tier, tierName: TIER_NAMES[tier] };
  }

  /** Sets a vendor's level (the marketplace's backend, or an approved staff request). */
  async setTier(sql: Sql, tenantId: string, vendorId: string, tier: KycTier, actor: string, reason: string): Promise<{ from: KycTier; to: KycTier }> {
    const v = await sql.maybeOne<{ kyc_tier: number }>(
      `SELECT kyc_tier FROM vendors WHERE id = $1 AND tenant_id = $2 FOR NO KEY UPDATE`,
      [vendorId, tenantId],
    );
    if (!v) throw Errors.notFound('Vendor');
    const from = v.kyc_tier as KycTier;
    if (from !== tier) await this.applyTier(sql, tenantId, vendorId, from, tier, actor, reason);
    return { from, to: tier };
  }

  private async applyTier(sql: Sql, tenantId: string, vendorId: string, from: KycTier, to: KycTier, actor: string, reason: string) {
    await sql.exec(`UPDATE vendors SET kyc_tier = $2 WHERE id = $1`, [vendorId, to]);
    await this.audit.record(sql, {
      tenantId,
      actor,
      action: 'kyc.tier_changed',
      target: { type: 'vendor', id: vendorId },
      details: { from, to, reason },
    });
    // Tells the vendor's logins (NotificationsService).
    await sql.exec(`INSERT INTO outbox (tenant_id, topic, payload) VALUES ($1, 'vendor.kyc_tier_changed', $2)`, [
      tenantId,
      { vendorId, from, to },
    ]);
  }

  /** The limits in force for a marketplace: its own where set, the defaults otherwise. */
  async tenantLimits(tenantId: string) {
    const rows = await this.db.tenant(tenantId).many<{
      tier: number;
      currency: Currency;
      per_withdrawal: bigint;
      daily: bigint;
      monthly: bigint;
      custom: boolean;
    }>(
      `SELECT DISTINCT ON (tier, currency) tier, currency, per_withdrawal, daily, monthly, tenant_id IS NOT NULL AS custom
       FROM kyc_limits WHERE tenant_id = $1 OR tenant_id IS NULL
       ORDER BY tier, currency, tenant_id NULLS LAST`,
      [tenantId],
    );
    return rows.map((r) => ({
      tier: r.tier,
      currency: r.currency,
      perWithdrawal: String(r.per_withdrawal),
      daily: String(r.daily),
      monthly: String(r.monthly),
      custom: r.custom,
    }));
  }

  /** A marketplace's own limits for one level and currency. Level 2 can't be below level 1. */
  async setTenantLimit(tenantId: string, input: LimitInput, actor: string) {
    if (!(input.perWithdrawal <= input.daily && input.daily <= input.monthly)) {
      throw Errors.validation('Limits must satisfy perWithdrawal ≤ daily ≤ monthly');
    }
    await this.db.tx(async (sql) => {
      await sql.exec(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`kyc_limits:${tenantId}`]);
      const other = await sql.maybeOne<{ per_withdrawal: string; daily: string; monthly: string }>(
        `SELECT per_withdrawal, daily, monthly FROM kyc_limits WHERE tier = $1 AND currency = $2 AND (tenant_id = $3 OR tenant_id IS NULL)
         ORDER BY tenant_id NULLS LAST LIMIT 1`,
        [input.tier === 1 ? 2 : 1, input.currency, tenantId],
      );
      if (other) {
        const [lo, hi] = input.tier === 1 ? [input, toLimit(other)] : [toLimit(other), input];
        if (lo.perWithdrawal > hi.perWithdrawal || lo.daily > hi.daily || lo.monthly > hi.monthly) {
          throw Errors.validation('Level 2 limits can’t be lower than level 1');
        }
      }
      await sql.exec(
        `INSERT INTO kyc_limits (tenant_id, tier, currency, per_withdrawal, daily, monthly) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'), tier, currency)
         DO UPDATE SET per_withdrawal = excluded.per_withdrawal, daily = excluded.daily, monthly = excluded.monthly, updated_at = now()`,
        [tenantId, input.tier, input.currency, input.perWithdrawal.toString(), input.daily.toString(), input.monthly.toString()],
      );
      await this.audit.record(sql, {
        tenantId,
        actor,
        action: 'kyc.limits_changed',
        target: { type: 'kyc_limits', id: `${input.tier}:${input.currency}` },
        details: { tier: input.tier, currency: input.currency, perWithdrawal: input.perWithdrawal.toString(), daily: input.daily.toString(), monthly: input.monthly.toString() },
      });
    }, { tenantId });
    return this.tenantLimits(tenantId);
  }
}

const toLimit = (r: { per_withdrawal: string; daily: string; monthly: string }) => ({
  perWithdrawal: BigInt(r.per_withdrawal),
  daily: BigInt(r.daily),
  monthly: BigInt(r.monthly),
});

/** Every word of the registry's first and last names appears in the bank's name (middle names are optional). */
export function namesMatch(person: { firstName: string; lastName: string }, accountName: string): boolean {
  const have = new Set(normaliseName(accountName).split(' '));
  const need = normaliseName(`${person.firstName} ${person.lastName}`).split(' ').filter(Boolean);
  return need.length > 0 && need.every((w) => have.has(w));
}

function limitMessage(limit: string, tier: KycTier): string {
  const raise = tier < 2 ? ' Verify further to raise it.' : '';
  switch (limit) {
    case 'per_withdrawal':
      return `That’s more than your level allows in one withdrawal.${raise}`;
    case 'daily':
      return `That would take you over your limit for the last 24 hours.${raise}`;
    default:
      return `That would take you over your limit for the last 30 days.${raise}`;
  }
}
