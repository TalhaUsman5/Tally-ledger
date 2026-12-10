import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { Redis } from 'ioredis';
import { type AppConfig, CONFIG } from '../config.js';
import { Errors } from '../common/errors.js';

// INCR and set the expiry on the first hit, atomically. Returns [count, ttlMs].
const FIXED_WINDOW = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return { n, redis.call('PTTL', KEYS[1]) }`;

export interface Limit {
  /** Key, e.g. `login:email:ada@example.com`. */
  key: string;
  max: number;
  windowSeconds: number;
}

/**
 * Fixed-window rate limits in Redis, shared by every API instance.
 *
 * Redis is the right home here and the wrong one for idempotency: a lost
 * counter costs a few extra attempts, while a lost idempotency record could
 * move money twice. So this fails OPEN: if Redis is down, requests go through
 * and an error is logged. A stricter deployment could fail closed on login.
 */
@Injectable()
export class RateLimiter implements OnApplicationShutdown {
  private readonly logger = new Logger(RateLimiter.name);
  readonly redis: Redis;

  constructor(@Inject(CONFIG) config: AppConfig) {
    this.redis = new Redis(config.redisUrl, {
      lazyConnect: true,
      enableOfflineQueue: false, // fail fast instead of queueing while disconnected
      maxRetriesPerRequest: 1,
      connectTimeout: 1_000,
    });
    this.redis.on('error', (err: Error) => this.logger.warn(`redis: ${err.message}`));
    this.redis.connect().catch(() => undefined); // reconnects in the background
  }

  /** Counts one hit against every limit; throws 429 if any is exceeded. */
  async hit(...limits: Limit[]): Promise<void> {
    for (const limit of limits) {
      let count: number;
      let ttlMs: number;
      try {
        [count, ttlMs] = (await this.redis.eval(FIXED_WINDOW, 1, `rl:${limit.key}`, limit.windowSeconds * 1000)) as [number, number];
      } catch (err) {
        this.logger.error(`rate limit check skipped (${limit.key}): ${(err as Error).message}`);
        continue;
      }
      if (count > limit.max) throw Errors.rateLimited(Math.max(1, Math.ceil(ttlMs / 1000)));
    }
  }

  /** Clears a counter, e.g. failed logins after a successful one. */
  async reset(key: string): Promise<void> {
    await this.redis.del(`rl:${key}`).catch(() => undefined);
  }

  async ping(): Promise<boolean> {
    try {
      return (await this.redis.ping()) === 'PONG';
    } catch {
      return false;
    }
  }

  onApplicationShutdown(): void {
    this.redis.disconnect();
  }
}
