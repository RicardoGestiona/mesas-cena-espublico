import type { Redis } from "@upstash/redis";
import { describe, expect, it, vi } from "vitest";
import { UpstashRateLimiter } from "@/server/rate-limit";

/** Minimal Redis double: the sliding-window limiter only calls `evalsha` (`eval` on NOSCRIPT). */
function fakeRedis(evalsha: () => Promise<unknown>): Redis {
  return { evalsha, eval: evalsha } as unknown as Redis;
}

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

  it("fails closed when Redis does not answer before the timeout", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const limiter = new UpstashRateLimiter(fakeRedis(() => new Promise<never>(() => undefined)), 3, 20);
    expect(await limiter.allow(nextKey())).toBe(false);
  });

  it("logs the timeout without the client key", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
    const limiter = new UpstashRateLimiter(fakeRedis(() => new Promise<never>(() => undefined)), 3, 20);
    await limiter.allow("192.0.2.77");
    expect(lines.map((l) => JSON.parse(l).event)).toContain("rate_limit.timeout");
    expect(lines.join("\n")).not.toContain("192.0.2.77");
  });
});
