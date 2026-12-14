import { sha256 } from '../src/common/hash.js';
import { loadConfig } from '../src/config.js';
import { Database } from '../src/db/database.js';

import { DEMO_API_KEY } from './demo-constants.js';

/** Creates the demo tenant, keyed by LEDGER_API_KEY (or the local dev key). Safe to run twice. */

const db = new Database(loadConfig().databaseUrl);
try {
  const tenant = await db.sql.one<{ id: string }>(
    // sandbox_signups: unknown Google accounts get a sandbox store (demo only).
    // A 5-minute bank-change hold, not 24 hours: the demo logins are shared, and
    // one visitor changing a store's bank would block everyone's withdrawals.
    `INSERT INTO tenants (name, api_key_hash, commission_bps, payout_hold_seconds, sandbox_signups, bank_change_hold_seconds)
     VALUES ('Demo Marketplace', $1, 1000, 604800, true, 300)
     ON CONFLICT (api_key_hash) DO UPDATE SET name = EXCLUDED.name, sandbox_signups = true, bank_change_hold_seconds = 300 RETURNING id`,
    [sha256(DEMO_API_KEY)],
  );
  console.log(`tenant  ${tenant.id}`);
  const shown = process.env.LEDGER_API_KEY ? `${DEMO_API_KEY.slice(0, 6)}… (from LEDGER_API_KEY)` : DEMO_API_KEY;
  console.log(`api key ${shown}   (commission 10%, payout hold 7 days, bank-change hold 5 minutes)`);
} finally {
  await db.close();
}
