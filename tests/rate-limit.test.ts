import type { Redis } from "@upstash/redis";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RATE_LIMIT_TIMEOUT_MS, RateLimiterUnavailableError, UpstashRateLimiter } from "@/server/rate-limit";
import { TEST_DOMAINS, TEST_PEPPER } from "./helpers";

type ScriptCall = { command: "evalsha" | "eval"; script: string; keys: string[]; args: unknown[] };
type ScriptReply = (call: ScriptCall) => Promise<unknown>;

/**
 * Minimal Redis double that records every script call. The installed @upstash/ratelimit
 * sliding window calls `evalsha(hash, [currentKey, previousKey], [tokens, now, windowMs, increment])`
 * and retries with `eval(script, keys, args)` only when the error mentions NOSCRIPT. Since 2.2.4 it
 * takes that EVALSHA path only when `redis.client.baseUrl` is an Upstash host (production always is);
 * any other host goes straight to EVAL.
 */
function fakeRedis(
  evalsha: ScriptReply,
  evalScript: ScriptReply = evalsha,
  baseUrl = "https://example-db.upstash.io",
): { redis: Redis; calls: ScriptCall[] } {
  const calls: ScriptCall[] = [];
  const record = (command: ScriptCall["command"], reply: ScriptReply) => (script: string, keys: string[], args: unknown[]) => {
    const call = { command, script, keys, args };
    calls.push(call);
    return reply(call);
  };
  const redis = {
    client: { baseUrl },
    evalsha: record("evalsha", evalsha),
    eval: record("eval", evalScript),
  } as unknown as Redis;
  return { redis, calls };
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
    const limiter = new UpstashRateLimiter(fakeRedis(async () => [2, 3]).redis, 3);
    expect(await limiter.allow(nextKey())).toBe(true);
  });

  it("denies when the sliding window is exhausted", async () => {
    const limiter = new UpstashRateLimiter(fakeRedis(async () => [-1, 3]).redis, 3);
    expect(await limiter.allow(nextKey())).toBe(false);
  });

  it("scopes keys to the ACL prefix and passes perMinute as the token limit", async () => {
    const { redis, calls } = fakeRedis(async () => [6, 7]);
    const key = nextKey();
    expect(await new UpstashRateLimiter(redis, 7).allow(key)).toBe(true);

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call.command).toBe("evalsha");
    // The `mesas-ratelimit` ACL user only matches ~rl:lookup:*; any other prefix gets NOPERM in production.
    expect(call.keys.length).toBeGreaterThan(0);
    for (const redisKey of call.keys) expect(redisKey.startsWith("rl:lookup:")).toBe(true);
    expect(call.keys[0]).toContain(key);
    expect(call.args[0]).toBe(7);
  });

  it("falls back to EVAL with the same keys and args when EVALSHA answers NOSCRIPT", async () => {
    const { redis, calls } = fakeRedis(
      async () => {
        throw new Error("NOSCRIPT No matching script. Please use EVAL.");
      },
      async () => [2, 3],
    );
    expect(await new UpstashRateLimiter(redis, 3).allow(nextKey())).toBe(true);

    expect(calls.map((c) => c.command)).toEqual(["evalsha", "eval"]);
    const [sha, script] = calls;
    expect(script.script).not.toBe(sha.script); // full Lua source, not the hash
    expect(script.keys).toEqual(sha.keys);
    expect(script.args).toEqual(sha.args);
    expect(script.keys[0].startsWith("rl:lookup:")).toBe(true);
    expect(script.args[0]).toBe(3);
  });

  it("keeps the ACL prefix and token limit on the direct EVAL path used for non-Upstash hosts", async () => {
    const { redis, calls } = fakeRedis(async () => [4, 5], undefined, "https://redis.internal.example");
    expect(await new UpstashRateLimiter(redis, 5).allow(nextKey())).toBe(true);

    expect(calls.map((c) => c.command)).toEqual(["eval"]);
    for (const redisKey of calls[0].keys) expect(redisKey.startsWith("rl:lookup:")).toBe(true);
    expect(calls[0].args[0]).toBe(5);
  });

  it("fails closed as unavailable when Redis does not answer before the timeout", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const limiter = new UpstashRateLimiter(fakeRedis(hang).redis, 3, 20);
    const outcome = limiter.allow(nextKey());
    await expect(outcome).rejects.toBeInstanceOf(RateLimiterUnavailableError);
    await expect(outcome).rejects.toMatchObject({ reason: "timeout" });
  });

  it("fails closed as unavailable when Redis rejects the call (e.g. NOPERM)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const limiter = new UpstashRateLimiter(fakeRedis(reject).redis, 3);
    const outcome = limiter.allow(nextKey());
    // Never resolves to `true`: a Redis error must not let the request through.
    await expect(outcome).rejects.toBeInstanceOf(RateLimiterUnavailableError);
    await expect(outcome).rejects.toMatchObject({ reason: "error" });
  });

  it("logs the outage without the client key or the Redis error message", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
    await expect(new UpstashRateLimiter(fakeRedis(hang).redis, 3, 20).allow("192.0.2.77")).rejects.toThrow();
    await expect(new UpstashRateLimiter(fakeRedis(reject).redis, 3).allow("192.0.2.78")).rejects.toThrow();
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

  describe("default timeout", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("is 2 s", () => {
      expect(RATE_LIMIT_TIMEOUT_MS).toBe(2_000);
    });

    it("applies RATE_LIMIT_TIMEOUT_MS when no timeout is passed", async () => {
      vi.useFakeTimers();
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const limiter = new UpstashRateLimiter(fakeRedis(hang).redis, 3);
      let settled: unknown;
      const outcome = limiter.allow(nextKey()).then(
        (allowed) => (settled = { allowed }),
        (error: unknown) => (settled = error),
      );

      await vi.advanceTimersByTimeAsync(RATE_LIMIT_TIMEOUT_MS - 1);
      expect(settled).toBeUndefined(); // still waiting on Redis one tick before the default
      await vi.advanceTimersByTimeAsync(1);
      await outcome;
      expect(settled).toBeInstanceOf(RateLimiterUnavailableError);
      expect(settled).toMatchObject({ reason: "timeout" });
    });
  });
});

describe("rateLimiter() factory", () => {
  /** Fresh module graph so the serverEnv() and rateLimiter() singletons are rebuilt from these vars. */
  async function loadFactory(env: Record<string, string>) {
    vi.stubEnv("EMAIL_HMAC_PEPPER", TEST_PEPPER);
    vi.stubEnv("ALLOWED_EMAIL_DOMAINS", TEST_DOMAINS.join(","));
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    vi.resetModules();
    return import("@/server/rate-limit");
  }

  it("wires the Upstash limiter when SEATING_STORE=redis with valid runtime credentials", async () => {
    const mod = await loadFactory({
      SEATING_STORE: "redis",
      RUNTIME_REDIS_URL: "https://example-db.upstash.io",
      RUNTIME_REDIS_SEATING_TOKEN: "seating-token-value",
      RUNTIME_REDIS_RATELIMIT_TOKEN: "ratelimit-token-value",
    });
    const limiter = mod.rateLimiter();
    expect(limiter).toBeInstanceOf(mod.UpstashRateLimiter);
    expect(limiter).not.toBeInstanceOf(mod.MemoryRateLimiter);
    expect(mod.rateLimiter()).toBe(limiter); // singleton
  });

  it("wires the in-memory limiter when SEATING_STORE=memory", async () => {
    const mod = await loadFactory({ SEATING_STORE: "memory", RATE_LIMIT_PER_MINUTE: "2" });
    const limiter = mod.rateLimiter();
    expect(limiter).toBeInstanceOf(mod.MemoryRateLimiter);
    expect(limiter).not.toBeInstanceOf(mod.UpstashRateLimiter);
    const key = nextKey();
    expect([await limiter.allow(key), await limiter.allow(key), await limiter.allow(key)]).toEqual([true, true, false]);
  });
});
