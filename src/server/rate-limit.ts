import "server-only";
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import { redisClient, serverEnv } from "./env";
import { logger } from "./logger";

/**
 * After this, `limit()` resolves instead of waiting for Redis. Redis runs in the
 * same region as the functions (fra1), so a healthy call is far below 2 s.
 */
export const RATE_LIMIT_TIMEOUT_MS = 2_000;

/**
 * The limiter could not decide (Redis timed out or rejected the call). Distinct
 * from "limited" so callers answer a service error, never a rate-limit message,
 * and never let the request through.
 */
export class RateLimiterUnavailableError extends Error {
  override readonly name = "RateLimiterUnavailableError";

  constructor(readonly reason: "timeout" | "error") {
    super(`Rate limiter unavailable: ${reason}`);
  }
}

export interface RateLimiter {
  /**
   * Returns true if the request identified by `key` is allowed, false if it is limited.
   * Throws RateLimiterUnavailableError when no decision can be made (fail closed).
   */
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
    let result: Awaited<ReturnType<Ratelimit["limit"]>>;
    try {
      result = await this.limiter.limit(key);
    } catch (error) {
      // Network error, ACL NOPERM, Upstash 5xx. Only the error name is logged: messages may echo the key.
      logger.warn("rate_limit.unavailable", {
        reason: "error",
        errorName: error instanceof Error ? error.name : "unknown",
      });
      throw new RateLimiterUnavailableError("error");
    }
    // On timeout the library resolves `success: true` without counting the request.
    // Fail closed: an unreachable limiter must not leave the lookup unthrottled.
    // This relies on the library's `reason === "timeout"` contract, which is why
    // @upstash/ratelimit is pinned to ~2.2.4 in package.json (checked by tests/rate-limit.test.ts).
    if (result.reason === "timeout") {
      logger.warn("rate_limit.unavailable", { reason: "timeout" });
      throw new RateLimiterUnavailableError("timeout");
    }
    return result.success;
  }
}

/** Local development only: fixed window per process. */
export class MemoryRateLimiter implements RateLimiter {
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
