import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { AppError, Errors } from '../common/errors.js';
import { Database, type Queryable, type Sql } from '../db/database.js';
import { type Bank, PAYMENT_PROVIDER, type PaymentProvider, ProviderUnavailableError } from '../payments/provider.js';
import { type PayoutAccountRow, maskAccountNumber } from './rows.js';
import { VendorsService } from './vendors.service.js';

/** Payouts to a verified bank account are in naira (Nigerian NUBAN numbers). */
const PAYOUT_CURRENCY = 'NGN';
const BANKS_TTL_MS = 6 * 60 * 60 * 1000;

/** Upper-case, single spaces, no punctuation: how banks differ in writing the same name. */
export const normaliseName = (name: string) =>
  name
    .toUpperCase()
    .replace(/[^A-Z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Where a vendor's money goes (migrations/010).
 *
 * Setting an account is two steps, so a typo can't send money to a stranger:
 * lookup() asks the bank who holds the account and shows the vendor that name;
 * set() asks again and saves the account only if the name the vendor confirmed
 * is still the bank's answer. Replacing an account starts the tenant's hold
 * (24 hours by default) and notifies the vendor's users, so a stolen login
 * can't quietly redirect the next payout.
 */
@Injectable()
export class PayoutAccountsService {
  private banksCache: { at: number; banks: Bank[] } | null = null;

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    @Inject(VendorsService) private readonly vendors: VendorsService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async banks(): Promise<Bank[]> {
    if (this.banksCache && Date.now() - this.banksCache.at < BANKS_TTL_MS) return this.banksCache.banks;
    const banks = await this.callProvider(() => this.provider.listBanks(PAYOUT_CURRENCY));
    banks.sort((a, b) => a.name.localeCompare(b.name));
    this.banksCache = { at: Date.now(), banks };
    return banks;
  }

  /** Who holds this account, according to the bank. */
  async lookup(input: { bankCode: string; accountNumber: string }): Promise<{ bank: Bank; accountName: string }> {
    if (!/^\d{10}$/.test(input.accountNumber)) throw Errors.validation('accountNumber must be 10 digits');
    const bank = (await this.banks()).find((b) => b.code === input.bankCode);
    if (!bank) throw Errors.validation('Unknown bank', { bankCode: input.bankCode });
    const resolved = await this.callProvider(() => this.provider.resolveAccount(input));
    if (!resolved) {
      throw new AppError(422, 'account_not_found', `${bank.name} has no account ${input.accountNumber}, or won't confirm who holds it`);
    }
    return { bank, accountName: resolved.accountName };
  }

  /** The vendor's current account, or null. */
  async active(sql: Queryable, vendorId: string): Promise<PayoutAccountRow | null> {
    return sql.maybeOne<PayoutAccountRow>(`SELECT * FROM payout_accounts WHERE vendor_id = $1 AND status = 'active'`, [vendorId]);
  }

  async current(tenantId: string, vendorId: string): Promise<PayoutAccountRow | null> {
    const sql = this.db.tenant(tenantId);
    await this.vendors.get(sql, tenantId, vendorId);
    return this.active(sql, vendorId);
  }

  /**
   * Saves a verified account as the vendor's payout destination.
   * `confirmedName` is the name lookup() showed the person; if the bank now
   * says otherwise, nothing is saved. Saving the account already in use
   * changes nothing (and restarts no hold).
   */
  async set(
    tenantId: string,
    vendorId: string,
    input: { bankCode: string; accountNumber: string; confirmedName: string },
    actor: string,
    /**
     * Runs first inside the transaction that saves the account (the caller's
     * step-up grant is spent here), so the change and its permission commit or
     * roll back together.
     */
    authorize?: (sql: Sql) => Promise<void>,
  ): Promise<{ account: PayoutAccountRow; changed: boolean }> {
    await this.vendors.get(this.db.tenant(tenantId), tenantId, vendorId);
    const { bank, accountName } = await this.lookup(input);
    if (normaliseName(accountName) !== normaliseName(input.confirmedName)) {
      throw new AppError(409, 'account_name_mismatch', 'The bank gives a different name for this account. Look it up again and check it.', {
        accountName,
      });
    }

    // Outside the transaction: no row locks held across a network call.
    const { recipientCode } = await this.callProvider(() =>
      this.provider.createRecipient({ name: accountName, bankCode: bank.code, accountNumber: input.accountNumber, currency: PAYOUT_CURRENCY }),
    );

    return this.db.tx(async (sql) => {
      if (authorize) await authorize(sql);
      // Serialises changes to this vendor's account (NO KEY: new orders and
      // withdrawals referencing the vendor aren't blocked). A withdrawal holds
      // the active account FOR SHARE, so a change waits for it, and vice versa.
      await sql.one(`SELECT id FROM vendors WHERE id = $1 FOR NO KEY UPDATE`, [vendorId]);
      const previous = await sql.maybeOne<PayoutAccountRow>(
        `SELECT * FROM payout_accounts WHERE vendor_id = $1 AND status = 'active' FOR UPDATE`,
        [vendorId],
      );
      if (previous && previous.bank_code === bank.code && previous.account_number === input.accountNumber) {
        return { account: previous, changed: false };
      }
      if (previous) {
        await sql.exec(`UPDATE payout_accounts SET status = 'replaced', replaced_at = now() WHERE id = $1`, [previous.id]);
      }
      // The first account is usable at once; a replacement waits out the hold.
      const account = await sql.one<PayoutAccountRow>(
        `INSERT INTO payout_accounts (tenant_id, vendor_id, source, bank_code, bank_name, account_number, account_name, recipient_code, usable_from, created_by)
         SELECT $1, $2, 'verified', $3, $4, $5, $6, $7,
                now() + CASE WHEN $8::boolean THEN make_interval(secs => t.bank_change_hold_seconds) ELSE interval '0' END, $9
         FROM tenants t WHERE t.id = $1
         RETURNING *`,
        [tenantId, vendorId, bank.code, bank.name, input.accountNumber, accountName, recipientCode, previous !== null, actor],
      );
      await this.audit.record(sql, {
        tenantId,
        actor,
        action: previous ? 'payout_account.changed' : 'payout_account.added',
        target: { type: 'vendor', id: vendorId },
        details: {
          to: describe(account),
          from: previous ? describe(previous) : null,
          usableFrom: account.usable_from.toISOString(),
        },
      });
      if (previous) {
        // Tells the vendor's users through the notification feed and push (NotificationsService).
        await sql.exec(`INSERT INTO outbox (tenant_id, topic, payload) VALUES ($1, 'vendor.payout_account_changed', $2)`, [
          tenantId,
          { vendorId, payoutAccountId: account.id },
        ]);
      }
      return { account, changed: true };
    }, { tenantId });
  }

  private async callProvider<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ProviderUnavailableError) throw Errors.providerUnavailable();
      throw err;
    }
  }
}

const describe = (a: PayoutAccountRow) =>
  a.source === 'verified'
    ? { bank: a.bank_name, account: maskAccountNumber(a.account_number), name: a.account_name }
    : { recipient: a.recipient_code };
