export interface AppConfig {
  port: number;
  databaseUrl: string;
  paystackMode: 'fake' | 'live';
  paystackSecretKey: string;
  paystackBaseUrl: string;
  paystackTimeoutMs: number;
  jobsEnabled: boolean;
  fxSpreadBps: number;
  fxQuoteTtlSeconds: number;
  jwtSecret: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  redisUrl: string;
  pushMode: 'fake' | 'expo';
  expoAccessToken: string | undefined;
  /**
   * Express's "trust proxy": a hop count (a number), or addresses/subnets such as
   * loopback. Env values are strings, and Express reads the string "1" as an
   * address, not one hop, which would make every client look like the proxy.
   */
  trustProxy: number | string | undefined;
  /** Browser origins allowed to call the API (native apps don't need CORS). */
  corsOrigins: string[];
  /** Google OAuth client; Google sign-in is off unless both are set. */
  googleClientId: string | undefined;
  googleClientSecret: string | undefined;
  /** Cap on self-serve sandbox stores per tenant (Google sign-in, demo only). */
  sandboxStoreLimit: number;
  /** json in production (one object per line, for a log pipeline), pretty elsewhere. */
  logFormat: 'json' | 'pretty';
  logLevel: 'info' | 'debug';
  /** How often the jobs reconcile every tenant's books; 0 turns it off. */
  reconIntervalMinutes: number;
  /** Where alerts are posted (Slack-style incoming webhook); unset, they are only logged. */
  alertWebhookUrl: string | undefined;
  /**
   * A secret (32+ characters) that the key sealing authenticator secrets at rest
   * is derived from. Unset, JWT_SECRET is used instead, which ties the two
   * together: rotating JWT_SECRET would then break every authenticator app.
   */
  mfaEncryptionKey: string | undefined;
}

/** Dev-only signing secret. Production refuses to start without JWT_SECRET. */
export const DEV_JWT_SECRET = 'dev-only-jwt-secret-change-me-0123456789abcdef';

export const CONFIG = Symbol('CONFIG');

/** Secret used to sign simulated webhooks in fake mode. Never used in live mode. */
export const FAKE_PAYSTACK_SECRET = 'sk_test_fake_paystack_secret';

/**
 * Connection strings pasted into a host's settings often carry the quotes from
 * a .env file, or a stray space. Strip those, then insist on a real URL: a
 * malformed one otherwise fails later as a baffling DNS error ("ENOTFOUND base").
 * Never echoes the value, which holds a password.
 */
export function connectionUrl(name: string, raw: string | undefined, schemes: string[]): string | undefined {
  if (raw === undefined) return undefined;
  let value = raw.trim();
  const quoted = /^(["'])(.*)\1$/s.exec(value);
  if (quoted) value = quoted[2]!.trim();
  if (value === '') return undefined;
  let scheme: string;
  try {
    scheme = new URL(value).protocol.replace(/:$/, '');
  } catch {
    throw new Error(`${name} is not a valid URL. Paste only the connection string, without the variable name.`);
  }
  if (!schemes.includes(scheme)) {
    throw new Error(`${name} must start with ${schemes.map((s) => `${s}://`).join(' or ')}, got ${scheme}://`);
  }
  return value;
}

const PG = ['postgres', 'postgresql'];

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const mode = env.PAYSTACK_MODE ?? 'fake';
  if (mode !== 'fake' && mode !== 'live') {
    throw new Error(`PAYSTACK_MODE must be "fake" or "live", got "${mode}"`);
  }
  const secret = env.PAYSTACK_SECRET_KEY || (mode === 'fake' ? FAKE_PAYSTACK_SECRET : '');
  if (mode === 'live' && !secret) {
    throw new Error('PAYSTACK_SECRET_KEY is required when PAYSTACK_MODE=live');
  }
  const production = env.NODE_ENV === 'production';
  // The fake provider ships /dev endpoints that mark charges paid: in production
  // that would mint money, so it takes an explicit opt-in (a public demo).
  if (production && mode === 'fake' && env.ALLOW_FAKE_PAYSTACK !== 'true') {
    throw new Error('PAYSTACK_MODE=fake is refused in production unless ALLOW_FAKE_PAYSTACK=true (demo deployments only)');
  }
  const jwtSecret = env.JWT_SECRET ?? (production ? '' : DEV_JWT_SECRET);
  if (jwtSecret.length < 32) throw new Error('JWT_SECRET must be set to at least 32 characters');
  const pushMode = env.PUSH_MODE ?? 'expo';
  if (pushMode !== 'fake' && pushMode !== 'expo') throw new Error(`PUSH_MODE must be "fake" or "expo", got "${pushMode}"`);
  return {
    port: Number(env.PORT ?? 3000),
    databaseUrl: connectionUrl('DATABASE_URL', env.DATABASE_URL, PG) ?? 'postgres://ledger:ledger@localhost:5433/ledger',
    paystackMode: mode,
    paystackSecretKey: secret,
    paystackBaseUrl: env.PAYSTACK_BASE_URL ?? 'https://api.paystack.co',
    paystackTimeoutMs: Number(env.PAYSTACK_TIMEOUT_MS ?? 10_000),
    jobsEnabled: (env.JOBS_ENABLED ?? 'true') === 'true',
    fxSpreadBps: Number(env.FX_SPREAD_BPS ?? 100),
    fxQuoteTtlSeconds: Number(env.FX_QUOTE_TTL_SECONDS ?? 60),
    jwtSecret,
    accessTokenTtlSeconds: Number(env.ACCESS_TOKEN_TTL_SECONDS ?? 900),
    refreshTokenTtlSeconds: Number(env.REFRESH_TOKEN_TTL_SECONDS ?? 30 * 86_400),
    redisUrl: connectionUrl('REDIS_URL', env.REDIS_URL, ['redis', 'rediss']) ?? 'redis://localhost:6380/0',
    pushMode,
    expoAccessToken: env.EXPO_ACCESS_TOKEN || undefined,
    trustProxy: trustProxySetting(env.TRUST_PROXY),
    corsOrigins: (env.CORS_ORIGINS ?? (production ? '' : 'http://localhost:8081'))
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
    googleClientId: env.GOOGLE_CLIENT_ID?.trim() || undefined,
    googleClientSecret: env.GOOGLE_CLIENT_SECRET?.trim() || undefined,
    sandboxStoreLimit: Number(env.SANDBOX_STORE_LIMIT ?? 200),
    logFormat: (env.LOG_FORMAT ?? (production ? 'json' : 'pretty')) === 'json' ? 'json' : 'pretty',
    logLevel: env.LOG_LEVEL === 'debug' ? 'debug' : 'info',
    reconIntervalMinutes: Number(env.RECON_INTERVAL_MINUTES ?? 360),
    alertWebhookUrl: connectionUrl('ALERT_WEBHOOK_URL', env.ALERT_WEBHOOK_URL, ['https', 'http']),
    mfaEncryptionKey: mfaKey(env.MFA_ENCRYPTION_KEY),
  };
}

function mfaKey(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (value.length < 32) throw new Error('MFA_ENCRYPTION_KEY must be at least 32 characters (openssl rand -hex 32)');
  return value;
}

function trustProxySetting(raw: string | undefined): number | string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  return /^\d+$/.test(value) ? Number(value) : value;
}

/** The direct (unpooled) connection for migrations, falling back to the app's own. */
export function migrationUrl(config: AppConfig, env: NodeJS.ProcessEnv = process.env): string {
  return (
    connectionUrl('MIGRATION_DATABASE_URL', env.MIGRATION_DATABASE_URL, PG) ??
    connectionUrl('DATABASE_URL_UNPOOLED', env.DATABASE_URL_UNPOOLED, PG) ??
    config.databaseUrl
  );
}

