import { randomBytes } from 'node:crypto';
import { sha256 } from '../src/common/hash.js';
import { Database, type Sql } from '../src/db/database.js';
import { AccountsService, type AccountSpec } from '../src/ledger/accounts.service.js';
import { LedgerService } from '../src/ledger/ledger.service.js';
import type { Account } from '../src/ledger/ledger.types.js';

export function testDatabase(max = 30): Database {
  return new Database(process.env.DATABASE_URL!, max);
}

export interface TestTenant {
  id: string;
  apiKey: string;
}

/** Each test gets a fresh tenant, so tests never see each other's data. */
export async function createTenant(
  sql: Sql,
  // VAT defaults to none here so older specs keep their exact amounts; the VAT spec sets it.
  opts: { commissionBps?: number; payoutHoldSeconds?: number; vatBps?: number } = {},
): Promise<TestTenant> {
  const apiKey = `sk_test_${randomBytes(16).toString('hex')}`;
  const row = await sql.one<{ id: string }>(
    `INSERT INTO tenants (name, api_key_hash, commission_bps, payout_hold_seconds, vat_bps)
     VALUES ('test tenant', $1, $2, $3, $4) RETURNING id`,
    [sha256(apiKey), opts.commissionBps ?? 1000, opts.payoutHoldSeconds ?? 604800, opts.vatBps ?? 0],
  );
  return { id: row.id, apiKey };
}

export const wallet = (name: string): AccountSpec => ({
  code: `ext:${name}`,
  type: 'liability',
  allowNegative: false,
  balanceMode: 'eager',
});

export const funding = (name = 'funding'): AccountSpec => ({
  code: `ext:${name}`,
  type: 'asset',
  allowNegative: true,
  balanceMode: 'eager',
});

export async function makeAccount(db: Database, tenantId: string, spec: AccountSpec, currency = 'NGN'): Promise<Account> {
  return new AccountsService().ensure(db.sql, tenantId, spec, currency);
}

/** Moves `amount` from an asset funding account into a liability wallet. */
export async function fund(db: Database, tenantId: string, from: Account, to: Account, amount: bigint): Promise<void> {
  await db.tx((sql) =>
    new LedgerService().post(sql, {
      tenantId,
      idempotencyKey: `fund:${randomBytes(8).toString('hex')}`,
      kind: 'test_funding',
      lines: [
        { accountId: from.id, amount },
        { accountId: to.id, amount: -amount },
      ],
    }),
  );
}
