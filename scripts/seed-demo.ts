/**
 * Demo history for the vendor dashboard: six months of orders, settlements,
 * refunds, payout releases, withdrawals and an FX conversion for three vendors.
 *
 * Running the live flows would stamp everything "today", so this is written as
 * a *historical import*: each event goes through LedgerService.post with an
 * `effectiveAt` (the accounting date), in chronological order, using the same
 * journal keys and account codes as the live services. Reconciliation runs at
 * the end and the script fails if the books don't agree.
 *
 *   npm run db:seed && npm run db:seed-demo
 */
import { sha256 } from '../src/common/hash.js';
import { loadConfig } from '../src/config.js';
import { Database } from '../src/db/database.js';
import { importHistory, type VendorPlan } from '../src/demo/history.js';
import { ReconService } from '../src/recon/recon.service.js';
import { DEMO_API_KEY } from './demo-constants.js';

const VENDORS: VendorPlan[] = [
  {
    name: 'Adire Atelier',
    bank: { code: '058', name: 'Guaranty Trust Bank', accountNumber: '0123456781', accountName: 'ADIRE ATELIER LIMITED', recipient: 'RCP_adireatelier01' },
    ngnPrices: [12_500, 18_000, 24_500, 32_000, 45_000, 68_000],
    usdPrices: [35, 60, 95, 140],
    ordersPerMonth: [9, 18],
    usdShare: 0.12,
    withdrawEveryDays: 14,
    fx: true,
  },
  {
    name: 'Mama Put Kitchen',
    bank: { code: '057', name: 'Zenith Bank', accountNumber: '2034567892', accountName: 'MAMA PUT KITCHEN ENTERPRISES', recipient: 'RCP_mamaputkitchen' },
    ngnPrices: [3_500, 5_200, 7_800, 9_500],
    usdPrices: [],
    ordersPerMonth: [20, 26],
    usdShare: 0,
    withdrawEveryDays: 7,
    fx: false,
  },
  {
    name: 'Ikeja Gadget Hub',
    bank: { code: '044', name: 'Access Bank', accountNumber: '0698765433', accountName: 'IKEJA GADGET HUB VENTURES', recipient: 'RCP_ikejagadgethub' },
    ngnPrices: [28_000, 65_000, 120_000, 245_000],
    usdPrices: [180, 320],
    ordersPerMonth: [4, 7],
    usdShare: 0.1,
    withdrawEveryDays: 21,
    fx: false,
  },
];


const db = new Database(loadConfig().databaseUrl);
try {
  const tenant = await db.sql.maybeOne<{ id: string }>(`SELECT id FROM tenants WHERE api_key_hash = $1`, [sha256(DEMO_API_KEY)]);
  if (!tenant) throw new Error('Demo tenant missing: run "npm run db:seed" first');

  const existing = await db.sql.many<{ name: string }>(`SELECT name FROM vendors WHERE tenant_id = $1 AND name = ANY($2::text[])`, [
    tenant.id,
    VENDORS.map((v) => v.name),
  ]);
  if (existing.length) {
    console.log(`Demo vendors already exist (${existing.map((v) => v.name).join(', ')}); nothing to do.`);
  } else {
    // One transaction for the whole import: if the connection drops part-way,
    // nothing is committed and the seed can simply be run again.
    const imported = await db.tx(
      async (sql) => {
        const created: { id: string; plan: VendorPlan }[] = [];
        for (const p of VENDORS) {
          const v = await sql.one<{ id: string }>(
            // Level 1 (identity verified), like the vendors that were there before levels existed.
            `INSERT INTO vendors (tenant_id, name, created_at, kyc_tier) VALUES ($1, $2, now() - interval '190 days', 1) RETURNING id`,
            [tenant.id, p.name],
          );
          created.push({ id: v.id, plan: p });
        }
        return importHistory(sql, tenant.id, created, 20261210);
      },
      { retries: 0 },
    );
    console.log(`Imported ${imported} events for ${VENDORS.length} vendors.`);
  }

  const recon = await new ReconService(db).run(tenant.id);
  for (const c of recon.checks) console.log(`  ${c.ok ? '✓' : '✗'} ${c.name}${c.ok ? '' : ` ${JSON.stringify(c.breaks)}`}`);
  if (!recon.ok) {
    console.error('Reconciliation failed after seeding.');
    process.exitCode = 1;
  }
} finally {
  await db.close();
}
