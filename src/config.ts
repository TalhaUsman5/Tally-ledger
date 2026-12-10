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
  trustProxy: string | undefined;
  /** Browser origins allowed to call the API (native apps don't need CORS). */
  corsOrigins: string[];
}

/** Dev-only signing secret. Production refuses to start without JWT_SECRET. */
export const DEV_JWT_SECRET = 'dev-only-jwt-secret-change-me-0123456789abcdef';

export const CONFIG = Symbol('CONFIG');

/** Secret used to sign simulated webhooks in fake mode. Never used in live mode. */
export const FAKE_PAYSTACK_SECRET = 'sk_test_fake_paystack_secret';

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
    databaseUrl: env.DATABASE_URL ?? 'postgres://ledger:ledger@localhost:5433/ledger',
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
    redisUrl: env.REDIS_URL ?? 'redis://localhost:6380/0',
    pushMode,
    expoAccessToken: env.EXPO_ACCESS_TOKEN || undefined,
    trustProxy: env.TRUST_PROXY || undefined,
    corsOrigins: (env.CORS_ORIGINS ?? (production ? '' : 'http://localhost:8081'))
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
  };
}
