import "server-only";
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import { redisClient, serverEnv } from "./env";
import { logger } from "./logger";

/** Library default, made explicit: after this, `limit()` resolves instead of waiting for Redis. */
const RATE_LIMIT_TIMEOUT_MS = 5_000;

export interface RateLimiter {
  /** Returns true if the request identified by `key` is allowed. */
  allow(key: string): Promise<boolean>;
}

export class UpstashRateLimiter implements RateLimiter {
  private readonly limiter: Ratelimit;

  constructor(redis: Redis, perMinute: number, timeoutMs: number = RATE_LIMIT_TIMEOUT_MS) {
    this.limiter = new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(perMinute, "1 m"),
      // Must match the `mesas-ratelimit` ACL key pattern (~rl:lookup:*).
      prefix: "rl:lookup",
      timeout: timeoutMs,
    });
  }

  async allow(key: string): Promise<boolean> {
    const { success, reason } = await this.limiter.limit(key);
    // On timeout the library resolves `success: true` without counting the request.
    // Fail closed: an unreachable limiter must not leave the lookup unthrottled.
    if (reason === "timeout") {
      logger.warn("rate_limit.timeout");
      return false;
    }
    return success;
  }
}

/** Local development only: fixed window per process. */
class MemoryRateLimiter implements RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly perMinute: number) {}

  async allow(key: string): Promise<boolean> {
    const now = Date.now();
    const entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) {
      this.hits.set(key, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    entry.count += 1;
    return entry.count <= this.perMinute;
  }
}

let limiter: RateLimiter | undefined;

export function rateLimiter(): RateLimiter {
  if (!limiter) {
    const env = serverEnv();
    limiter =
      env.SEATING_STORE === "redis"
        ? new UpstashRateLimiter(redisClient(env, "ratelimit"), env.RATE_LIMIT_PER_MINUTE)
        : new MemoryRateLimiter(env.RATE_LIMIT_PER_MINUTE);
  }
  return limiter;
}
