import { randomBytes, randomInt } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppError } from '../common/errors.js';
import { sha256 } from '../common/hash.js';
import { type AppConfig, CONFIG } from '../config.js';
import type { Sql } from '../db/database.js';
import { importHistory, type VendorPlan } from './history.js';

/** Two months of a small fashion store: enough for every screen to have something on it. */
const SANDBOX_PLAN: Omit<VendorPlan, 'name' | 'bank'> = {
  ngnPrices: [6_500, 12_000, 18_500, 27_000, 39_000],
  usdPrices: [25, 45, 80],
  ordersPerMonth: [10, 16],
  usdShare: 0.15,
  withdrawEveryDays: 10,
  fx: false,
  months: 2,
};

/** Who a sandbox store is for: just what naming and seeding need (an OIDC identity fits). */
export interface SandboxOwner {
  subject: string;
  name: string | null;
  givenName: string | null;
}

export const noStoreError = () =>
  new AppError(403, 'no_store', 'No store is linked to this Google account. Ask your marketplace for an invite.');

/**
 * Self-serve sandbox stores for the public demo. Real stores are onboarded by
 * the marketplace; a tenant opts in to this with `sandbox_signups`, and it only
 * ever runs against the fake payment provider.
 */
@Injectable()
export class SandboxService {
  private readonly logger = new Logger(SandboxService.name);

  constructor(@Inject(CONFIG) private readonly config: AppConfig) {}

  /** Creates a sandbox store with sample history, inside the caller's transaction. */
  async create(sql: Sql, owner: SandboxOwner): Promise<{ tenantId: string; vendorId: string }> {
    if (this.config.paystackMode !== 'fake') throw noStoreError();
    // NO KEY UPDATE serialises sandbox creation (so the cap holds) without
    // blocking the tenant's other writes, whose foreign keys take KEY SHARE.
    const tenant = await sql.maybeOne<{ id: string }>(
      `SELECT id FROM tenants WHERE sandbox_signups ORDER BY created_at LIMIT 1 FOR NO KEY UPDATE`,
    );
    if (!tenant) throw noStoreError();
    const { count } = await sql.one<{ count: string }>(`SELECT count(*) FROM vendors WHERE tenant_id = $1 AND sandbox`, [tenant.id]);
    if (Number(count) >= this.config.sandboxStoreLimit) {
      throw new AppError(403, 'sandbox_full', 'The demo has reached its limit of sandbox stores. Try a demo store instead.');
    }
    const first = (owner.givenName ?? owner.name?.split(/\s+/)[0] ?? '').trim().slice(0, 24);
    const name = first ? `${first}’s Store` : 'Your Store';
    const vendor = await sql.one<{ id: string }>(
      // Level 1, so the sample history's withdrawals (and the visitor's own) are allowed.
      `INSERT INTO vendors (tenant_id, name, sandbox, created_at, kyc_tier)
       VALUES ($1, $2, true, now() - interval '65 days', 1) RETURNING id`,
      [tenant.id, name],
    );
    // A made-up account at a real bank code, named after the store.
    const digits = String(randomInt(0, 1e9)).padStart(9, '0');
    const bank = {
      code: '058',
      name: 'Guaranty Trust Bank',
      accountNumber: `0${digits}`,
      accountName: name.toUpperCase().replace(/[^A-Z0-9 ]+/g, ''),
      recipient: `RCP_sandbox_${randomBytes(5).toString('hex')}`,
    };
    // Seeded from the Google account, so each sandbox has its own (stable) story.
    const seed = sha256(owner.subject).readUInt32BE(0);
    const events = await importHistory(sql, tenant.id, [{ id: vendor.id, plan: { name, bank, ...SANDBOX_PLAN } }], seed);
    this.logger.log(`sandbox store ${vendor.id} created with ${events} events`);
    return { tenantId: tenant.id, vendorId: vendor.id };
  }
}
