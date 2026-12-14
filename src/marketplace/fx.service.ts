import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { AppError, Errors } from '../common/errors.js';
import type { Tenant } from '../common/http.js';
import { convertMinor, type Currency, formatRational, parseDecimal, type Rational } from '../common/money.js';
import { type AppConfig, CONFIG } from '../config.js';
import { Database } from '../db/database.js';
import { AccountsService, SystemAccounts, vendorAvailableAccount } from '../ledger/accounts.service.js';
import { LedgerService } from '../ledger/ledger.service.js';
import type { FxQuoteRow } from './rows.js';
import { VendorsService } from './vendors.service.js';

/**
 * Mid-market units per 1 USD. Static so the demo is reproducible; a real
 * deployment would read a rate provider and cache it (Redis is a good fit).
 */
const UNITS_PER_USD: Record<Currency, string> = {
  USD: '1',
  NGN: '1550.00',
  GHS: '15.50',
  KES: '129.00',
  ZAR: '18.20',
};

/**
 * Two-step FX: a quote locks the rate and both amounts for a short TTL; the
 * conversion executes that quote once. The quote id is the natural
 * idempotency key, so a retried conversion cannot convert twice.
 */
@Injectable()
export class FxService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(LedgerService) private readonly ledger: LedgerService,
    @Inject(AccountsService) private readonly accounts: AccountsService,
    @Inject(VendorsService) private readonly vendors: VendorsService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /** Exact rate from→to with the spread taken out, as a fraction. */
  rate(from: Currency, to: Currency): Rational {
    const f = parseDecimal(UNITS_PER_USD[from]);
    const t = parseDecimal(UNITS_PER_USD[to]);
    const keep = BigInt(10_000 - this.config.fxSpreadBps);
    // (t.num/t.den) / (f.num/f.den) * keep/10000
    return { num: t.num * f.den * keep, den: t.den * f.num * 10_000n };
  }

  async quote(tenant: Tenant, vendorId: string, input: { from: Currency; to: Currency; amount: bigint }): Promise<FxQuoteRow> {
    if (input.from === input.to) throw Errors.validation('from and to currencies must differ');
    await this.vendors.get(this.db.tenant(tenant.id), tenant.id, vendorId);
    const rate = this.rate(input.from, input.to);
    const toAmount = convertMinor(input.amount, input.from, input.to, rate);
    if (toAmount <= 0n) throw new AppError(422, 'amount_too_small', 'Amount converts to zero');
    return this.db.tenant(tenant.id).one<FxQuoteRow>(
      `INSERT INTO fx_quotes (id, tenant_id, vendor_id, from_currency, to_currency, from_amount, to_amount, rate, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(secs => $9)) RETURNING *`,
      [randomUUID(), tenant.id, vendorId, input.from, input.to, input.amount.toString(), toAmount.toString(), formatRational(rate), this.config.fxQuoteTtlSeconds],
    );
  }

  async convert(tenant: Tenant, vendorId: string, quoteId: string): Promise<FxQuoteRow> {
    return this.db.tx(async (sql) => {
      const q = await sql.maybeOne<FxQuoteRow & { expired: boolean }>(
        `SELECT *, expires_at < now() AS expired FROM fx_quotes WHERE id = $1 AND tenant_id = $2 AND vendor_id = $3 FOR UPDATE`,
        [quoteId, tenant.id, vendorId],
      );
      if (!q) throw Errors.notFound('Quote');
      if (q.used_at) return q;
      if (q.expired) throw Errors.invalidState('quote_expired', 'The quote has expired; request a new one');

      const t = tenant.id;
      const fromWallet = await this.accounts.ensure(sql, t, vendorAvailableAccount(vendorId), q.from_currency);
      const toWallet = await this.accounts.ensure(sql, t, vendorAvailableAccount(vendorId), q.to_currency);
      const fromFx = await this.accounts.ensure(sql, t, SystemAccounts.fxTrading, q.from_currency);
      const toFx = await this.accounts.ensure(sql, t, SystemAccounts.fxTrading, q.to_currency);
      // Each currency balances on its own through the FX trading accounts:
      //   from: DR vendor wallet, CR fx trading     to: DR fx trading, CR vendor wallet
      const { journal } = await this.ledger.post(sql, {
        tenantId: t,
        idempotencyKey: `fx:${q.id}`,
        kind: 'fx_conversion',
        metadata: { quoteId: q.id, rate: q.rate },
        lines: [
          { accountId: fromWallet.id, amount: q.from_amount },
          { accountId: fromFx.id, amount: -q.from_amount },
          { accountId: toFx.id, amount: q.to_amount },
          { accountId: toWallet.id, amount: -q.to_amount },
        ],
      });
      return sql.one<FxQuoteRow>(`UPDATE fx_quotes SET used_at = now(), journal_id = $2 WHERE id = $1 RETURNING *`, [
        q.id,
        journal.id,
      ]);
    }, { tenantId: tenant.id });
  }
}
