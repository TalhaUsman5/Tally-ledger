import { sha256 } from '../src/common/hash.js';
import { loadConfig } from '../src/config.js';
import { Database } from '../src/db/database.js';

import { DEMO_API_KEY } from './demo-constants.js';

/** Creates a demo tenant with a fixed dev API key. Safe to run twice. */

const db = new Database(loadConfig().databaseUrl);
try {
  const tenant = await db.sql.one<{ id: string }>(
    `INSERT INTO tenants (name, api_key_hash, commission_bps, payout_hold_seconds)
     VALUES ('Demo Marketplace', $1, 1000, 604800)
     ON CONFLICT (api_key_hash) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    [sha256(DEMO_API_KEY)],
  );
  console.log(`tenant  ${tenant.id}`);
  console.log(`api key ${DEMO_API_KEY}   (commission 10%, payout hold 7 days)`);
} finally {
  await db.close();
}
