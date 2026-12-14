import { randomUUID } from "node:crypto";
import { ConfigError } from "@/server/env";
import { logger } from "@/server/logger";
import { LookupRequestSchema, MAX_BODY_BYTES, MIN_RESPONSE_MS } from "@/lib/lookup-request";
import { lookupTable, type LookupResult } from "@/server/lookup";
import { RateLimiterUnavailableError, rateLimiter } from "@/server/rate-limit";

type ApiBody = LookupResult | { status: "rate_limited" } | { status: "error" };

/**
 * Only same-origin JSON calls are processed. A cross-site page cannot send
 * `application/json` without a CORS preflight (which fails: no ACAO), and
 * `Sec-Fetch-Site` rejects cross-site browser requests explicitly. Checked
 * BEFORE the rate limiter so third-party pages opened on the venue wifi cannot
 * burn the shared NAT IP's budget. Independent of the email: no oracle.
 * Non-browser clients (import verifier) send no Sec-Fetch-Site and pass.
 */
function rejectionReason(request: Request): "content_type" | "cross_site" | null {
  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/json") return "content_type";
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") return "cross_site";
  return null;
}

function clientKey(request: Request): string {
  // Vercel overwrites x-forwarded-for and does not forward external IPs, to prevent
  // spoofing (https://vercel.com/docs/headers/request-headers#x-forwarded-for).
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}

/**
 * Reads at most MAX_BODY_BYTES without buffering the rest: a declared oversized
 * Content-Length is rejected unread, and the stream is cancelled as soon as the
 * cap is crossed (covers chunked bodies and lying Content-Length). Returns null
 * when the body is too large; the caller treats it like any other invalid body.
 */
async function readCappedBody(request: Request): Promise<string | null> {
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) return null;
  if (!request.body) return "";

  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.byteLength;
    if (bytes > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

async function respond(startedAt: number, body: ApiBody, status: number): Promise<Response> {
  const elapsed = Date.now() - startedAt;
  if (elapsed < MIN_RESPONSE_MS) {
    await new Promise((resolve) => setTimeout(resolve, MIN_RESPONSE_MS - elapsed));
  }
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request): Promise<Response> {
  const startedAt = Date.now();
  const requestId = randomUUID();

  try {
    const rejected = rejectionReason(request);
    if (rejected) {
      logger.warn("lookup.rejected", { requestId, reason: rejected });
      return respond(startedAt, { status: "error" }, 403);
    }

    if (!(await rateLimiter().allow(clientKey(request)))) {
      logger.warn("lookup.rate_limited", { requestId });
      return respond(startedAt, { status: "rate_limited" }, 429);
    }

    const raw = await readCappedBody(request);
    let json: unknown = null;
    if (raw === null) {
      // Observability only: the response stays the uniform `not_found`. Never log the body itself.
      logger.warn("lookup.body_too_large", { requestId, limitBytes: MAX_BODY_BYTES });
    } else {
      try {
        json = JSON.parse(raw);
      } catch {
        json = null;
      }
    }
    // A missing privacy-notice acknowledgement is just another invalid body: same store read, same `not_found`.
    const parsed = LookupRequestSchema.safeParse(json);
    const result = await lookupTable(parsed.success ? parsed.data.email : "");

    logger.info("lookup.completed", {
      requestId,
      outcome: result.status,
      durationMs: Date.now() - startedAt,
    });
    return respond(startedAt, result, 200);
  } catch (error) {
    if (error instanceof RateLimiterUnavailableError) {
      // Infrastructure outage, not abuse: 503 with the generic body, never a "wait a minute" 429.
      logger.warn("lookup.unavailable", { requestId, reason: error.reason });
      return respond(startedAt, { status: "error" }, 503);
    }
    logger.error("lookup.failed", {
      requestId,
      errorName: error instanceof Error ? error.name : "unknown",
      // Variable names only, never values: makes misconfiguration diagnosable from runtime logs.
      invalidEnv: error instanceof ConfigError ? error.fields.join(",") : undefined,
    });
    return respond(startedAt, { status: "error" }, 500);
  }
}
