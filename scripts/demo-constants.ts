/**
 * Demo credentials shared by the seed scripts.
 *
 * The API key defaults to a public value for local development only. Seeding
 * any other database requires LEDGER_API_KEY: the default is in a public
 * repository, so anyone could use it against a deployed demo.
 */
const PUBLIC_DEV_KEY = 'sk_dev_marketplace_demo';

function demoApiKey(): string {
  const key = process.env.LEDGER_API_KEY?.trim() || PUBLIC_DEV_KEY;
  const url = process.env.DATABASE_URL ?? '';
  const local = url === '' || /@(localhost|127\.0\.0\.1|postgres)(:\d+)?\//.test(url);
  if (key === PUBLIC_DEV_KEY && !local) {
    throw new Error('Set LEDGER_API_KEY to a secret value (24+ characters) before seeding a non-local database');
  }
  if (key !== PUBLIC_DEV_KEY && key.length < 24) throw new Error('LEDGER_API_KEY must be at least 24 characters');
  return key;
}

export const DEMO_API_KEY = demoApiKey();
/** Deliberately public: the demo stores' sign-in, shown on the sign-in pages. */
export const DEMO_PASSWORD = 'tally-demo-2026';
