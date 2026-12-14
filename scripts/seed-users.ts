import { hashPassword } from '../src/auth/passwords.js';
import { sha256 } from '../src/common/hash.js';
import { loadConfig } from '../src/config.js';
import { Database } from '../src/db/database.js';
import { DEMO_API_KEY, DEMO_PASSWORD } from './demo-constants.js';

/**
 * Demo logins for the mobile app: one per vendor of the demo tenant, plus an
 * ops user. Safe to run again (existing emails are left alone).
 */
const slug = (name: string) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

const db = new Database(loadConfig().databaseUrl);
try {
  const tenant = await db.sql.maybeOne<{ id: string }>(`SELECT id FROM tenants WHERE api_key_hash = $1`, [sha256(DEMO_API_KEY)]);
  if (!tenant) throw new Error('Demo tenant not found. Run "npm run db:seed" first.');
  const vendors = await db.sql.many<{ id: string; name: string }>(`SELECT id, name FROM vendors WHERE tenant_id = $1 ORDER BY created_at`, [tenant.id]);
  const hash = await hashPassword(DEMO_PASSWORD); // one hash is fine for demo accounts
  const users = [
    ...vendors.map((v) => ({ email: `${slug(v.name)}@tally.demo`, role: 'vendor', vendorId: v.id as string | null })),
    { email: 'ops@tally.demo', role: 'ops', vendorId: null },
    // A second staff member: adjustments need someone other than the requester to approve.
    { email: 'admin@tally.demo', role: 'admin', vendorId: null },
  ];
  for (const u of users) {
    const created = await db.sql.exec(
      `INSERT INTO users (tenant_id, email, password_hash, role, vendor_id) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (email) DO NOTHING`,
      [tenant.id, u.email, hash, u.role, u.vendorId],
    );
    console.log(`${created ? 'created ' : 'exists  '} ${u.role.padEnd(6)} ${u.email}`);
  }
  console.log(`password for all demo users: ${DEMO_PASSWORD}`);
} finally {
  await db.close();
}
