import { Injectable } from '@nestjs/common';
import { Errors } from '../common/errors.js';
import type { Sql } from '../db/database.js';
import type { Account, AccountType, BalanceMode } from './ledger.types.js';

export interface AccountSpec {
  code: string;
  type: AccountType;
  allowNegative: boolean;
  balanceMode: BalanceMode;
}

const lazySystem = (code: string, type: AccountType): AccountSpec => ({
  code,
  type,
  allowNegative: true,
  balanceMode: 'lazy',
});

/**
 * Platform accounts, one per tenant and currency. They are 'lazy': touched by
 * nearly every transaction, so they take no row lock and keep no balance row.
 */
export const SystemAccounts = {
  /** Asset: money Paystack holds for us (charges in, transfers and refunds out). */
  paystackBalance: lazySystem('system:paystack_balance', 'asset'),
  /** Expense: Paystack's processing fees on charges. */
  paystackFees: lazySystem('system:paystack_fees', 'expense'),
  /** Revenue: marketplace commission. */
  commission: lazySystem('system:commission_revenue', 'revenue'),
  /** Liability: VAT charged on commission, owed to the tax authority until remitted. */
  vatPayable: lazySystem('system:vat_payable', 'liability'),
  /** Liability: vendor money on its way out in a transfer. */
  withdrawalsClearing: lazySystem('system:clearing:withdrawals', 'liability'),
  /** Liability: buyer money on its way back in a refund. */
  refundsClearing: lazySystem('system:clearing:refunds', 'liability'),
  /** Equity: the platform's position in each currency from FX conversions. */
  fxTrading: lazySystem('system:fx_trading', 'equity'),
  /** Expense: approved manual adjustments to vendor balances (goodwill credits, corrections). */
  adjustments: lazySystem('system:adjustments', 'expense'),
  /** Asset: settlements Paystack has paid out that the bank statement doesn't show yet. */
  settlementsInTransit: lazySystem('system:settlements_in_transit', 'asset'),
  /** Asset: settled money the bank statement shows arrived in the marketplace's bank account. */
  bank: lazySystem('system:bank', 'asset'),
} satisfies Record<string, AccountSpec>;

const guardedLiability = (code: string): AccountSpec => ({
  code,
  type: 'liability',
  allowNegative: false,
  balanceMode: 'eager',
});

/** Buyer money held for one order until it is fulfilled or refunded. */
export const escrowAccount = (orderId: string) => guardedLiability(`escrow:order:${orderId}`);
/** Vendor earnings inside the refund window; not yet withdrawable. */
export const vendorPendingAccount = (vendorId: string) => guardedLiability(`vendor:${vendorId}:pending`);
/** Vendor money that can be withdrawn or converted. */
export const vendorAvailableAccount = (vendorId: string) => guardedLiability(`vendor:${vendorId}:available`);

/** Money set aside while a buyer's bank disputes a charge. */
export const disputeAccount = (disputeId: string) => guardedLiability(`dispute:${disputeId}`);
/**
 * Asset: what a vendor owes the marketplace, when a lost chargeback took more
 * than their balance held. Their next released sales repay it first.
 */
export const vendorReceivableAccount = (vendorId: string): AccountSpec => ({
  code: `vendor:${vendorId}:receivable`,
  type: 'asset',
  allowNegative: false,
  balanceMode: 'eager',
});

export interface AccountRow {
  id: string;
  tenant_id: string;
  code: string;
  type: AccountType;
  currency: string;
  allow_negative: boolean;
  balance_mode: BalanceMode;
  created_at: Date;
}

export function toAccount(row: AccountRow): Account {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    code: row.code,
    type: row.type,
    currency: row.currency,
    allowNegative: row.allow_negative,
    balanceMode: row.balance_mode,
    createdAt: row.created_at,
  };
}

@Injectable()
export class AccountsService {
  /**
   * Returns the account for (tenant, code, currency), creating it, and its
   * balance row if eager, when missing. Safe under concurrency: a racing
   * creator waits on the unique index and then reads the winner's row.
   */
  async ensure(sql: Sql, tenantId: string, spec: AccountSpec, currency: string): Promise<Account> {
    const created = await sql.maybeOne<AccountRow>(
      `INSERT INTO accounts (tenant_id, code, type, currency, allow_negative, balance_mode)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (tenant_id, code, currency) DO NOTHING
       RETURNING *`,
      [tenantId, spec.code, spec.type, currency, spec.allowNegative, spec.balanceMode],
    );
    // A separate statement, not a CTE: under row-level security the balance row's
    // policy looks the account up, and a statement can't see its own CTE's inserts.
    if (created && created.balance_mode === 'eager') {
      await sql.exec(`INSERT INTO account_balances (account_id, allow_negative) VALUES ($1, $2)`, [created.id, created.allow_negative]);
    }
    const row =
      created ??
      (await sql.one<AccountRow>(`SELECT * FROM accounts WHERE tenant_id = $1 AND code = $2 AND currency = $3`, [
        tenantId,
        spec.code,
        currency,
      ]));
    if (row.type !== spec.type || row.balance_mode !== spec.balanceMode || row.allow_negative !== spec.allowNegative) {
      throw new Error(`Account ${spec.code} exists with a different definition`);
    }
    return toAccount(row);
  }

  async get(sql: Sql, tenantId: string, accountId: string): Promise<Account> {
    const row = await sql.maybeOne<AccountRow>(`SELECT * FROM accounts WHERE id = $1 AND tenant_id = $2`, [
      accountId,
      tenantId,
    ]);
    if (!row) throw Errors.notFound('Account');
    return toAccount(row);
  }

  async findByCode(sql: Sql, tenantId: string, code: string, currency: string): Promise<Account | null> {
    const row = await sql.maybeOne<AccountRow>(
      `SELECT * FROM accounts WHERE tenant_id = $1 AND code = $2 AND currency = $3`,
      [tenantId, code, currency],
    );
    return row ? toAccount(row) : null;
  }

  /** Balance in the account's normal direction (a positive wallet balance is money owed to the vendor). */
  async balance(sql: Sql, account: Account): Promise<bigint> {
    if (account.balanceMode === 'eager') {
      const row = await sql.one<{ balance: bigint }>(`SELECT balance FROM account_balances WHERE account_id = $1`, [
        account.id,
      ]);
      return row.balance;
    }
    const row = await sql.one<{ balance: bigint }>(
      `SELECT COALESCE(SUM(p.amount), 0)::bigint * CASE WHEN a.type IN ('asset', 'expense') THEN 1 ELSE -1 END AS balance
       FROM accounts a LEFT JOIN postings p ON p.account_id = a.id
       WHERE a.id = $1 GROUP BY a.type`,
      [account.id],
    );
    return row.balance;
  }
}
