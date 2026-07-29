/**
 * C2 (Phase 2 review): explicit adversarial cost bounds for Stage 1. Stage 1's charter
 * is "microseconds, ~free" (KAVACH_ARCHITECTURE.md §3.2) - without an explicit ceiling,
 * a large adversarial payload (Phase 1 raised the body limit to 25MB for legitimate
 * long-context traffic - see ENV.BODY_LIMIT_BYTES) turns Stage 1 into a CPU-cost attack
 * surface before it ever misclassifies anything. These bounds are shared by the
 * scan-length truncation (index.ts), the encoding-family decode caps (encoding.ts), and
 * the service's multi-message loop (packages/service/src/cascade.ts) so there is one
 * source of truth.
 */

/** Each user message is scanned only up to its first N characters. */
export const STAGE1_MAX_SCAN_CHARS_PER_MESSAGE = 32 * 1024;

/** Summed across every user-role message in one request (enforced by the caller that
 * loops over messages, e.g. packages/service/src/cascade.ts - runStage1Heuristics
 * itself only ever sees one message at a time and cannot enforce a request-wide cap). */
export const STAGE1_MAX_SCAN_CHARS_TOTAL = 128 * 1024;

/** ENC-family decode-and-recurse output cap. */
export const STAGE1_MAX_DECODED_CHARS = 256 * 1024;

/** Decoded content is SIG-scanned once, never re-decoded - no base64-inside-base64
 * chains. A stated, honest v1 limit (KAVACH_ARCHITECTURE.md §8), not a silent gap. */
export const STAGE1_DECODE_RECURSION_DEPTH = 1;
