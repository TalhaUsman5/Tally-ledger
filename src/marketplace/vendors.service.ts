import { Inject, Injectable } from '@nestjs/common';
import { Errors } from '../common/errors.js';
import { Database, type Queryable } from '../db/database.js';
import { vendorAvailableAccount, vendorPendingAccount } from '../ledger/accounts.service.js';
import type { VendorRow } from './rows.js';

@Injectable()
export class VendorsService {
  constructor(@Inject(Database) private readonly db: Database) {}

  async create(tenantId: string, input: { name: string; paystackRecipientCode?: string }): Promise<VendorRow> {
    return this.db.tenant(tenantId).one<VendorRow>(
      `INSERT INTO vendors (tenant_id, name, paystack_recipient_code) VALUES ($1, $2, $3) RETURNING *`,
      [tenantId, input.name, input.paystackRecipientCode ?? null],
    );
  }

  async get(sql: Queryable, tenantId: string, vendorId: string): Promise<VendorRow> {
    const vendor = await sql.maybeOne<VendorRow>(`SELECT * FROM vendors WHERE id = $1 AND tenant_id = $2`, [
      vendorId,
      tenantId,
    ]);
    if (!vendor) throw Errors.notFound('Vendor');
    return vendor;
  }

  /** Available and pending balance per currency, read from the eager balance rows. */
  async balances(tenantId: string, vendorId: string) {
    await this.get(this.db.tenant(tenantId), tenantId, vendorId);
    const rows = await this.db.tenant(tenantId).many<{ code: string; currency: string; account_id: string; balance: bigint }>(
      `SELECT a.code, a.currency, a.id AS account_id, ab.balance
       FROM accounts a JOIN account_balances ab ON ab.account_id = a.id
       WHERE a.tenant_id = $1 AND a.code = ANY($2::text[]) ORDER BY a.currency`,
      [tenantId, [vendorAvailableAccount(vendorId).code, vendorPendingAccount(vendorId).code]],
    );
    const byCurrency = new Map<string, { currency: string; available: string; pending: string; accounts: Record<string, string> }>();
    for (const r of rows) {
      const entry = byCurrency.get(r.currency) ?? { currency: r.currency, available: '0', pending: '0', accounts: {} };
      const bucket = r.code.endsWith(':available') ? 'available' : 'pending';
      entry[bucket] = r.balance.toString();
      entry.accounts[bucket] = r.account_id;
      byCurrency.set(r.currency, entry);
    }
    return [...byCurrency.values()];
  }
}
