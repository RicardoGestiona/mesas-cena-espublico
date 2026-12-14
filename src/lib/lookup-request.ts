import { z } from "zod";

/** Largest request body (UTF-8 bytes) the route reads; anything bigger collapses into `not_found`. */
export const MAX_BODY_BYTES = 1024;

/** Uniform minimum latency of every response, so response time leaks nothing about the lookup outcome. */
export const MIN_RESPONSE_MS = 250;

/**
 * Contract of `POST /api/lookup`, shared by the client, the route and the import verifier.
 * `privacyNoticeAccepted` must be literally `true`: the attendee acknowledged the privacy
 * notice before the lookup. Any other body collapses into the uniform `not_found`.
 */
export const LookupRequestSchema = z.object({
  email: z.string().max(254),
  privacyNoticeAccepted: z.literal(true),
});

export type LookupRequest = z.infer<typeof LookupRequestSchema>;

export function lookupRequestBody(email: string): string {
  return JSON.stringify({ email, privacyNoticeAccepted: true } satisfies LookupRequest);
}
