import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { Errors } from '../common/errors.js';
import { Database, type Queryable } from '../db/database.js';
import { vendorAvailableAccount, vendorPendingAccount, vendorReceivableAccount } from '../ledger/accounts.service.js';
import type { VendorRow } from './rows.js';

@Injectable()
export class VendorsService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * `kycTier`: a marketplace that verifies its sellers itself can say how far
   * (it answers for that; it's audited). Otherwise a vendor starts at level 0.
   */
  async create(tenantId: string, input: { name: string; paystackRecipientCode?: string; kycTier?: 0 | 1 | 2 }): Promise<VendorRow> {
    return this.db.tx(async (sql) => {
      const vendor = await sql.one<VendorRow>(`INSERT INTO vendors (tenant_id, name, kyc_tier) VALUES ($1, $2, $3) RETURNING *`, [
        tenantId,
        input.name,
        input.kycTier ?? 0,
      ]);
      if (input.paystackRecipientCode) {
        // A recipient the marketplace created at Paystack itself: trusted as given
        // (source 'legacy'). Vendors can replace it with a verified bank account.
        await sql.exec(
          `INSERT INTO payout_accounts (tenant_id, vendor_id, source, recipient_code, usable_from, created_by)
           VALUES ($1, $2, 'legacy', $3, now(), 'service')`,
          [tenantId, vendor.id, input.paystackRecipientCode],
        );
      }
      // The recipient code is where this vendor's money goes: who set it matters.
      await this.audit.record(sql, {
        tenantId,
        actor: 'service',
        action: 'vendor.created',
        target: { type: 'vendor', id: vendor.id },
        details: { name: input.name, recipient: input.paystackRecipientCode ?? null, kycTier: input.kycTier ?? 0 },
      });
      return vendor;
    }, { tenantId });
  }

  async get(sql: Queryable, tenantId: string, vendorId: string): Promise<VendorRow> {
    const vendor = await sql.maybeOne<VendorRow>(`SELECT * FROM vendors WHERE id = $1 AND tenant_id = $2`, [
      vendorId,
      tenantId,
    ]);
    if (!vendor) throw Errors.notFound('Vendor');
    return vendor;
  }

  /**
   * Available and pending balance per currency, read from the eager balance
   * rows, and what the vendor owes (a lost chargeback larger than their balance).
   */
  async balances(tenantId: string, vendorId: string) {
    await this.get(this.db.tenant(tenantId), tenantId, vendorId);
    const rows = await this.db.tenant(tenantId).many<{ code: string; currency: string; account_id: string; balance: bigint }>(
      `SELECT a.code, a.currency, a.id AS account_id, ab.balance
       FROM accounts a JOIN account_balances ab ON ab.account_id = a.id
       WHERE a.tenant_id = $1 AND a.code = ANY($2::text[]) ORDER BY a.currency`,
      [tenantId, [vendorAvailableAccount(vendorId).code, vendorPendingAccount(vendorId).code, vendorReceivableAccount(vendorId).code]],
    );
    const byCurrency = new Map<string, { currency: string; available: string; pending: string; owed: string; accounts: Record<string, string> }>();
    for (const r of rows) {
      const entry = byCurrency.get(r.currency) ?? { currency: r.currency, available: '0', pending: '0', owed: '0', accounts: {} };
      const bucket = r.code.endsWith(':available') ? 'available' : r.code.endsWith(':receivable') ? 'owed' : 'pending';
      entry[bucket] = r.balance.toString();
      entry.accounts[bucket] = r.account_id;
      byCurrency.set(r.currency, entry);
    }
    return [...byCurrency.values()];
  }
}
