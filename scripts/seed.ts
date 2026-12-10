import { sha256 } from '../src/common/hash.js';
import { loadConfig } from '../src/config.js';
import { Database } from '../src/db/database.js';

import { DEMO_API_KEY } from './demo-constants.js';

/** Creates the demo tenant, keyed by LEDGER_API_KEY (or the local dev key). Safe to run twice. */

const db = new Database(loadConfig().databaseUrl);
try {
  const tenant = await db.sql.one<{ id: string }>(
    `INSERT INTO tenants (name, api_key_hash, commission_bps, payout_hold_seconds)
     VALUES ('Demo Marketplace', $1, 1000, 604800)
     ON CONFLICT (api_key_hash) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    [sha256(DEMO_API_KEY)],
  );
  console.log(`tenant  ${tenant.id}`);
  const shown = process.env.LEDGER_API_KEY ? `${DEMO_API_KEY.slice(0, 6)}… (from LEDGER_API_KEY)` : DEMO_API_KEY;
  console.log(`api key ${shown}   (commission 10%, payout hold 7 days)`);
} finally {
  await db.close();
}
