import type { Redis } from "@upstash/redis";
import { describe, expect, it, vi } from "vitest";
import { RateLimiterUnavailableError, UpstashRateLimiter } from "@/server/rate-limit";

/** Minimal Redis double: the sliding-window limiter only calls `evalsha` (`eval` on NOSCRIPT). */
function fakeRedis(evalsha: () => Promise<unknown>): Redis {
  return { evalsha, eval: evalsha } as unknown as Redis;
}

const hang = () => new Promise<never>(() => undefined);
const reject = async (): Promise<never> => {
  throw new Error("NOPERM this user has no permissions to run the 'evalsha' command");
};

let keyCounter = 0;
const nextKey = () => `client-${++keyCounter}`;

describe("UpstashRateLimiter", () => {
  it("allows while the sliding window has tokens left", async () => {
    // Lua reply: [remainingTokens, effectiveLimit].
    const limiter = new UpstashRateLimiter(fakeRedis(async () => [2, 3]), 3);
    expect(await limiter.allow(nextKey())).toBe(true);
  });

  it("denies when the sliding window is exhausted", async () => {
    const limiter = new UpstashRateLimiter(fakeRedis(async () => [-1, 3]), 3);
    expect(await limiter.allow(nextKey())).toBe(false);
  });

  it("fails closed as unavailable when Redis does not answer before the timeout", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const limiter = new UpstashRateLimiter(fakeRedis(hang), 3, 20);
    const outcome = limiter.allow(nextKey());
    await expect(outcome).rejects.toBeInstanceOf(RateLimiterUnavailableError);
    await expect(outcome).rejects.toMatchObject({ reason: "timeout" });
  });

  it("fails closed as unavailable when Redis rejects the call (e.g. NOPERM)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const limiter = new UpstashRateLimiter(fakeRedis(reject), 3);
    const outcome = limiter.allow(nextKey());
    // Never resolves to `true`: a Redis error must not let the request through.
    await expect(outcome).rejects.toBeInstanceOf(RateLimiterUnavailableError);
    await expect(outcome).rejects.toMatchObject({ reason: "error" });
  });

  it("logs the outage without the client key or the Redis error message", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
    await expect(new UpstashRateLimiter(fakeRedis(hang), 3, 20).allow("192.0.2.77")).rejects.toThrow();
    await expect(new UpstashRateLimiter(fakeRedis(reject), 3).allow("192.0.2.78")).rejects.toThrow();
    const events = lines.map((l) => JSON.parse(l) as { event: string; reason?: string });
    expect(events.filter((e) => e.event === "rate_limit.unavailable").map((e) => e.reason)).toEqual([
      "timeout",
      "error",
    ]);
    const output = lines.join("\n");
    expect(output).not.toContain("192.0.2.77");
    expect(output).not.toContain("192.0.2.78");
    expect(output).not.toContain("NOPERM");
  });
});
