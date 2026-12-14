import type { Redis } from "@upstash/redis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_BODY_BYTES, MIN_RESPONSE_MS } from "@/lib/lookup-request";
import { hmacEmail } from "@/server/crypto";
import { TEST_DOMAINS, TEST_PEPPER, writeHashedSeating } from "./helpers";

const LUCIA = "lucia.garcia@nexodigital.example";
let ipCounter = 0;

type PostHandler = (request: Request) => Promise<Response>;

/** Fresh module graph per test so env/repository/rate-limiter singletons are rebuilt. */
async function loadRoute(env: Record<string, string> = {}): Promise<PostHandler> {
  vi.stubEnv("EMAIL_HMAC_PEPPER", TEST_PEPPER);
  vi.stubEnv("ALLOWED_EMAIL_DOMAINS", TEST_DOMAINS.join(","));
  vi.stubEnv("SEATING_STORE", "memory");
  vi.stubEnv("SEATING_MEMORY_FILE", writeHashedSeating());
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.resetModules();
  return (await import("@/app/api/lookup/route")).POST;
}

function request(body: string, ip = `10.0.0.${++ipCounter}`): Request {
  return new Request("http://localhost/api/lookup", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": `${ip}, 203.0.113.9` },
    body,
  });
}

const json = (value: unknown) => JSON.stringify(value);
/** A well-formed body, as sent by the UI once the privacy notice is acknowledged. */
const lookup = (email: unknown) => json({ email, privacyNoticeAccepted: true });

describe("POST /api/lookup", () => {
  let POST: PostHandler;

  beforeEach(async () => {
    POST = await loadRoute();
  });

  it("returns only status and table for a known attendee", async () => {
    const response = await POST(request(lookup(LUCIA)));
    expect(response.status).toBe(200);
    // SAMPLE_CSV puts Lucía alone at table 7.
    expect(await response.json()).toStrictEqual({ status: "found", table: 7, tablemates: [] });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("answers every miss with a byte-identical body and status", async () => {
    const misses = [
      lookup("nadie@nexodigital.example"),
      lookup("lucia.garcia@gmail.com"),
      lookup("not-an-email"),
      lookup(42),
      json({ wrong: "shape" }),
      // Known attendee, but the privacy notice was not acknowledged.
      json({ email: LUCIA }),
      json({ email: LUCIA, privacyNoticeAccepted: false }),
      json({ email: LUCIA, privacyNoticeAccepted: "true" }),
      "not json",
      "",
      lookup(`${"a".repeat(2000)}@nexodigital.example`),
    ];
    const results = await Promise.all(
      misses.map(async (body) => {
        const response = await POST(request(body));
        return `${response.status}:${await response.text()}`;
      }),
    );
    expect(new Set(results)).toEqual(new Set([`200:${json({ status: "not_found" })}`]));
  });

  it("enforces the minimum latency on hits and misses alike", async () => {
    for (const body of [lookup(LUCIA), lookup("nadie@nexodigital.example"), "garbage"]) {
      const startedAt = performance.now();
      await POST(request(body));
      // Small tolerance for timer coarseness.
      expect(performance.now() - startedAt).toBeGreaterThanOrEqual(MIN_RESPONSE_MS - 5);
    }
  });

  it("rate-limits per client IP and keeps other IPs unaffected", async () => {
    POST = await loadRoute({ RATE_LIMIT_PER_MINUTE: "3" });
    const statuses = await Promise.all(
      Array.from({ length: 5 }, () => POST(request(lookup(LUCIA), "198.51.100.7")).then((r) => r.status)),
    );
    expect(statuses.filter((s) => s === 200)).toHaveLength(3);
    expect(statuses.filter((s) => s === 429)).toHaveLength(2);

    const other = await POST(request(lookup(LUCIA), "198.51.100.8"));
    expect(other.status).toBe(200);
  });

  describe("request body cap (MAX_BODY_BYTES)", () => {
    const NOT_FOUND = `200:${json({ status: "not_found" })}`;
    const utf8 = (text: string) => new TextEncoder().encode(text);

    /** Request whose body arrives as exactly these chunks, in order. */
    function chunkedRequest(chunks: Uint8Array[]): Request {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      });
      return new Request("http://localhost/api/lookup", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": `10.2.0.${++ipCounter}` },
        body,
        duplex: "half",
      } as RequestInit);
    }

    /** Streamed body that records how much of it the handler consumed. */
    function streamedRequest(chunk: string, headers: Record<string, string> = {}) {
      const stats = { pulls: 0, cancelled: false };
      const bytes = new TextEncoder().encode(chunk);
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            stats.pulls += 1;
            controller.enqueue(bytes); // endless: only the handler's cap stops it
          },
          cancel() {
            stats.cancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      const req = new Request("http://localhost/api/lookup", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": `10.1.0.${++ipCounter}`, ...headers },
        body,
        duplex: "half",
      } as RequestInit);
      return { req, stats };
    }

    const outcome = async (response: Response) => `${response.status}:${await response.text()}`;
    /** Valid lookup padded with trailing JSON whitespace to exactly `size` bytes. */
    const paddedLookup = (size: number) => {
      const body = lookup(LUCIA);
      return body + " ".repeat(size - new TextEncoder().encode(body).byteLength);
    };

    it("accepts a body of exactly the cap and rejects one byte more with the uniform not_found", async () => {
      const atCap = await POST(request(paddedLookup(MAX_BODY_BYTES)));
      expect(await atCap.json()).toStrictEqual({ status: "found", table: 7, tablemates: [] });
      expect(await outcome(await POST(request(paddedLookup(MAX_BODY_BYTES + 1))))).toBe(NOT_FOUND);
    });

    it("rejects a declared oversized Content-Length without reading the body", async () => {
      const { req, stats } = streamedRequest("x".repeat(256), { "content-length": String(MAX_BODY_BYTES + 1) });
      expect(await outcome(await POST(req))).toBe(NOT_FOUND);
      expect(stats.pulls).toBe(0);
    });

    it("stops reading an endless body without Content-Length once it crosses the cap", async () => {
      const { req, stats } = streamedRequest("x".repeat(512));
      expect(await outcome(await POST(req))).toBe(NOT_FOUND);
      expect(stats.cancelled).toBe(true);
      expect(stats.pulls).toBeLessThanOrEqual(Math.ceil(MAX_BODY_BYTES / 512) + 1);
    });

    it.each(["abc", "-1", "10"])(
      "falls back to the streaming cap when Content-Length is %j (malformed or under-declared)",
      async (contentLength) => {
        const { req, stats } = streamedRequest("x".repeat(512), { "content-length": contentLength });
        expect(await outcome(await POST(req))).toBe(NOT_FOUND);
        expect(stats.cancelled).toBe(true);
        expect(stats.pulls).toBeLessThanOrEqual(Math.ceil(MAX_BODY_BYTES / 512) + 1);
      },
    );

    it("counts the cap in UTF-8 bytes, not in UTF-16 characters", async () => {
      // Each "é" is 1 UTF-16 unit but 2 UTF-8 bytes; unknown keys are ignored by the schema.
      const withPad = (chars: number) => json({ email: LUCIA, privacyNoticeAccepted: true, pad: "é".repeat(chars) });
      const chars = MAX_BODY_BYTES - withPad(0).length;
      const body = withPad(chars);
      expect(body.length).toBe(MAX_BODY_BYTES);
      expect(utf8(body).byteLength).toBeGreaterThan(MAX_BODY_BYTES);

      expect(await outcome(await POST(request(body)))).toBe(NOT_FOUND);
      // Control: the same shape within the byte cap is a valid lookup.
      const underCap = await POST(request(withPad(Math.floor(chars / 2) - 1)));
      expect(await underCap.json()).toStrictEqual({ status: "found", table: 7, tablemates: [] });
    });

    it("decodes a multi-byte character split across two chunks", async () => {
      // U+00AA (2 UTF-8 bytes) folds to "a" under NFKC, so the lookup only matches if it is decoded intact.
      const bytes = utf8(lookup(LUCIA.replace("lucia", "luciª")));
      const split = bytes.indexOf(0xc2) + 1;
      expect(bytes[split]).toBe(0xaa);

      const response = await POST(chunkedRequest([bytes.slice(0, split), bytes.slice(split)]));
      expect(await response.json()).toStrictEqual({ status: "found", table: 7, tablemates: [] });
    });

    it("logs an oversized body as lookup.body_too_large without changing the response", async () => {
      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
      vi.spyOn(console, "error").mockImplementation((line: unknown) => void lines.push(String(line)));

      const startedAt = performance.now();
      const oversized = await POST(request(paddedLookup(MAX_BODY_BYTES + 1), "192.0.2.88"));
      const elapsed = performance.now() - startedAt;
      const miss = await POST(request(lookup("nadie@nexodigital.example")));

      expect(await outcome(oversized)).toBe(NOT_FOUND);
      expect(await outcome(miss)).toBe(NOT_FOUND);
      expect(oversized.headers.get("cache-control")).toBe("no-store");
      expect(elapsed).toBeGreaterThanOrEqual(MIN_RESPONSE_MS - 5);

      const events = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
      const tooLarge = events.filter((e) => e.event === "lookup.body_too_large");
      expect(tooLarge).toHaveLength(1); // only the oversized request, never the ordinary miss
      expect(tooLarge[0]).toMatchObject({ level: "warn", limitBytes: MAX_BODY_BYTES });
      expect(Object.keys(tooLarge[0]).sort()).toEqual(["event", "level", "limitBytes", "requestId", "ts"]);
      const output = lines.join("\n");
      for (const secret of [LUCIA, "lucia", "nadie", "192.0.2.88"]) expect(output).not.toContain(secret);
    });
  });

  it("logs no email, digest or IP", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
    vi.spyOn(console, "error").mockImplementation((line: unknown) => void lines.push(String(line)));

    await POST(request(lookup(LUCIA), "192.0.2.55"));
    await POST(request(lookup("nadie@nexodigital.example"), "192.0.2.55"));

    const output = lines.join("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const secret of [LUCIA, "lucia", "nadie", "nexodigital", hmacEmail(LUCIA, TEST_PEPPER), "192.0.2.55"]) {
      expect(output).not.toContain(secret);
    }
    for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
  });

  it("fails closed with a generic error when the store is unavailable", async () => {
    POST = await loadRoute({ SEATING_MEMORY_FILE: "/nonexistent/seating.json" });
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => void errors.push(String(line)));
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    const response = await POST(request(lookup(LUCIA)));
    expect(response.status).toBe(500);
    expect(await response.json()).toStrictEqual({ status: "error" });
    expect(errors.join("\n")).not.toContain("/nonexistent");
  });

  describe("rate limiter outage", () => {
    afterEach(() => {
      vi.doUnmock("@/server/rate-limit");
    });

    /**
     * Route wired to the real UpstashRateLimiter over a Redis double whose script call (EVAL or
     * EVALSHA) behaves as given. @upstash/ratelimit 2.2.4 (`safeEval`) uses EVALSHA with a NOSCRIPT
     * fallback to EVAL only when `redis.client.baseUrl` is an Upstash host, and EVAL otherwise. This
     * double has no `client.baseUrl`, so the test exercises the direct EVAL path; `evalsha` gets the
     * same reply only so a change of path in the library cannot silently alter the outcome.
     * The EVALSHA path itself is covered in tests/rate-limit.test.ts.
     */
    async function loadRouteWithRedis(scriptCall: () => Promise<unknown>): Promise<PostHandler> {
      vi.doMock("@/server/rate-limit", async (importOriginal) => {
        const actual = await importOriginal<typeof import("@/server/rate-limit")>();
        const redis = { eval: scriptCall, evalsha: scriptCall } as unknown as Redis;
        const limiter = new actual.UpstashRateLimiter(redis, 3, 20);
        return { ...actual, rateLimiter: () => limiter };
      });
      return loadRoute();
    }

    async function outageResponse(scriptCall: () => Promise<unknown>) {
      POST = await loadRouteWithRedis(scriptCall);
      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
      vi.spyOn(console, "error").mockImplementation((line: unknown) => void lines.push(String(line)));
      const startedAt = performance.now();
      const response = await POST(request(lookup(LUCIA), "192.0.2.66"));
      const events = lines.map((l) => JSON.parse(l) as { event: string; reason?: string });
      return { response, elapsed: performance.now() - startedAt, lines, events };
    }

    it("answers 503 error (not 429, not 200) when the limiter times out", async () => {
      const { response, elapsed, lines, events } = await outageResponse(() => new Promise<never>(() => undefined));
      expect(response.status).toBe(503);
      expect(await response.json()).toStrictEqual({ status: "error" });
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(elapsed).toBeGreaterThanOrEqual(MIN_RESPONSE_MS - 5);
      const unavailable = events.filter((e) => e.event === "lookup.unavailable");
      expect(unavailable).toHaveLength(1);
      expect(unavailable[0]).toMatchObject({ event: "lookup.unavailable", reason: "timeout" });
      expect(events.map((e) => e.event)).not.toContain("lookup.rate_limited");
      expect(events.map((e) => e.event)).not.toContain("lookup.failed");
      expect(lines.join("\n")).not.toContain("192.0.2.66");
    });

    it("answers an error status (not 429, not 200) when Redis rejects the limiter call", async () => {
      const { response, lines, events } = await outageResponse(async () => {
        throw new Error("NOPERM this user has no permissions to run the 'eval' command");
      });
      expect(response.status).not.toBe(200);
      expect(response.status).not.toBe(429);
      expect(response.status).toBe(503);
      expect(await response.json()).toStrictEqual({ status: "error" });
      const unavailable = events.filter((e) => e.event === "lookup.unavailable");
      expect(unavailable).toHaveLength(1);
      expect(unavailable[0]).toMatchObject({ event: "lookup.unavailable", reason: "error" });
      expect(events.map((e) => e.event)).not.toContain("lookup.rate_limited");
      expect(events.map((e) => e.event)).not.toContain("lookup.failed");
      expect(lines.join("\n")).not.toContain("192.0.2.66");
    });
  });


  describe("misconfiguration diagnostics", () => {
    async function failedLog(env: Record<string, string>): Promise<Record<string, unknown>> {
      POST = await loadRoute(env);
      const errors: string[] = [];
      vi.spyOn(console, "error").mockImplementation((line: unknown) => void errors.push(String(line)));
      const response = await POST(request(lookup(LUCIA)));
      expect(response.status).toBe(500);
      expect(await response.json()).toStrictEqual({ status: "error" });
      return JSON.parse(errors.find((l) => l.includes("lookup.failed"))!);
    }

    const RUNTIME_FIELDS = ["RUNTIME_REDIS_URL", "RUNTIME_REDIS_SEATING_TOKEN", "RUNTIME_REDIS_RATELIMIT_TOKEN"];
    const RUNTIME_ENV = {
      RUNTIME_REDIS_URL: "https://example.upstash.io",
      RUNTIME_REDIS_SEATING_TOKEN: "seating-token-value",
      RUNTIME_REDIS_RATELIMIT_TOKEN: "ratelimit-token-value",
    };
    const invalidEnv = (log: Record<string, unknown>) => String(log.invalidEnv).split(",").sort();

    it("names missing runtime Redis credentials when SEATING_STORE=redis", async () => {
      const log = await failedLog({ SEATING_STORE: "redis" });
      expect(log).toMatchObject({ errorName: "ConfigError" });
      expect(invalidEnv(log)).toEqual([...RUNTIME_FIELDS].sort());
    });

    it("reports every invalid variable at once, by name only", async () => {
      const log = await failedLog({ SEATING_STORE: "redis", EMAIL_HMAC_PEPPER: "short-secret-value" });
      expect(invalidEnv(log)).toEqual(["EMAIL_HMAC_PEPPER", ...RUNTIME_FIELDS].sort());
      expect(JSON.stringify(log)).not.toContain("short-secret-value");
    });

    it("never falls back to admin credentials (least privilege)", async () => {
      const log = await failedLog({
        SEATING_STORE: "redis",
        KV_REST_API_URL: "https://example.upstash.io",
        KV_REST_API_TOKEN: "admin-token-value",
        KV_REST_API_TOKEN_KV_REST_API_URL: "https://example.upstash.io",
        KV_REST_API_TOKEN_KV_REST_API_TOKEN: "prefixed-admin-token-value",
        UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
        UPSTASH_REDIS_REST_TOKEN: "upstash-admin-token-value",
      });
      expect(invalidEnv(log)).toEqual([...RUNTIME_FIELDS].sort());
      expect(JSON.stringify(log)).not.toContain("admin-token-value");
    });

    it("accepts the least-privilege runtime credentials without logging them", async () => {
      const log = await failedLog({ SEATING_STORE: "redis", EMAIL_HMAC_PEPPER: "short", ...RUNTIME_ENV });
      expect(log.invalidEnv).toBe("EMAIL_HMAC_PEPPER");
      expect(JSON.stringify(log)).not.toContain("token-value");
    });

    it("rejects blank runtime credentials by name", async () => {
      const log = await failedLog({ SEATING_STORE: "redis", ...RUNTIME_ENV, RUNTIME_REDIS_RATELIMIT_TOKEN: "   " });
      expect(log.invalidEnv).toBe("RUNTIME_REDIS_RATELIMIT_TOKEN");
    });
  });
});
