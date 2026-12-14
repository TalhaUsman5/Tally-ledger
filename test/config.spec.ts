import { describe, expect, it } from 'vitest';
import { connectionUrl, loadConfig, migrationUrl } from '../src/config.js';

const PG = ['postgres', 'postgresql'];
const URL_ = 'postgresql://user:secret@ep-x-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=verify-full';

describe('connection strings from host settings', () => {
  it('strips the quotes a .env file adds, and stray whitespace', () => {
    expect(connectionUrl('DATABASE_URL', `"${URL_}"`, PG)).toBe(URL_);
    expect(connectionUrl('DATABASE_URL', `  '${URL_}' \n`, PG)).toBe(URL_);
    expect(connectionUrl('DATABASE_URL', URL_, PG)).toBe(URL_);
  });

  it('names the variable, never the value, when it is not a URL', () => {
    const attempt = () => connectionUrl('DATABASE_URL', `DATABASE_URL=${URL_}`, PG);
    expect(attempt).toThrow(/DATABASE_URL/);
    try {
      attempt();
    } catch (err) {
      expect((err as Error).message).not.toContain('secret');
    }
    expect(() => connectionUrl('REDIS_URL', 'https://example.com', ['redis', 'rediss'])).toThrow(/redis:\/\/ or rediss:\/\//);
  });

  it('treats empty values as unset', () => {
    expect(connectionUrl('X', '', PG)).toBeUndefined();
    expect(connectionUrl('X', '""', PG)).toBeUndefined();
    expect(connectionUrl('X', undefined, PG)).toBeUndefined();
  });

  it('migrations prefer the direct connection', () => {
    const env = { DATABASE_URL: `"${URL_}"`, DATABASE_URL_UNPOOLED: '"postgresql://u:p@direct.example/db"' };
    const config = loadConfig(env);
    expect(config.databaseUrl).toBe(URL_);
    expect(migrationUrl(config, env)).toBe('postgresql://u:p@direct.example/db');
    expect(migrationUrl(config, { ...env, MIGRATION_DATABASE_URL: 'postgres://u:p@migrate.example/db' })).toBe('postgres://u:p@migrate.example/db');
  });
});

describe('redisTls', () => {
  it('turns TLS on for a plain redis:// Upstash URL', async () => {
    const { redisTls } = await import('../src/auth/rate-limiter.js');
    expect(redisTls('redis://default:pw@eu1-calm-fox-12345.upstash.io:6379')).toEqual({
      tls: { servername: 'eu1-calm-fox-12345.upstash.io' },
      upgraded: true,
    });
  });

  it('leaves rediss:// and local URLs alone', async () => {
    const { redisTls } = await import('../src/auth/rate-limiter.js');
    expect(redisTls('rediss://default:pw@eu1-calm-fox-12345.upstash.io:6379')).toEqual({ upgraded: false });
    expect(redisTls('redis://localhost:6380/0')).toEqual({ upgraded: false });
  });
});

describe('TRUST_PROXY', () => {
  it('is a hop count when numeric: Express reads the string "1" as an address', () => {
    const at = (TRUST_PROXY?: string) => loadConfig({ TRUST_PROXY } as NodeJS.ProcessEnv).trustProxy;
    expect(at('1')).toBe(1);
    expect(at(' 2 ')).toBe(2);
    expect(at('loopback')).toBe('loopback');
    expect(at('')).toBeUndefined();
    expect(at()).toBeUndefined();
  });
});
