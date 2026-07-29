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

/**
 * B1 (Phase 3 review): Stage 2's cost driver is per-chunk neural-net inference, not
 * regex scanning, so it needs its own, much tighter cap layered ON TOP OF Stage 1's
 * caps above - reusing Stage 1's 32KB/128KB caps unmodified would mean up to ~586
 * worst-case 256-token chunks per request (measured: 2.9-8.8s), hundreds of times over
 * the ~10ms Stage 2 budget. These caps are sized the same way Stage 1's were: an order
 * of magnitude above real payload sizes (train attack text: median 76 chars, p95 783
 * chars - both fit in a single chunk), comfortably below attacker-scale. Text beyond
 * either cap is a documented Stage 2 blind spot (KAVACH_ARCHITECTURE.md §8, mirrors the
 * decode-recursion-depth-1 precedent) - mitigated, not eliminated, by the fact that
 * Stage 1 still regex-scans the full 128KB regardless of Stage 2's cap.
 */
export const STAGE2_MAX_SCAN_CHARS_PER_MESSAGE = 2 * 1024;

/** Summed across every user-role message in one request, enforced by the caller that
 * loops over messages (packages/service/src/cascade.ts), same pattern as
 * STAGE1_MAX_SCAN_CHARS_TOTAL. Bounds the worst case to ~37 chunks/request (measured:
 * 130ms in one batched inference call - see embed.ts). */
export const STAGE2_MAX_SCAN_CHARS_TOTAL = 8 * 1024;

/** Model's hard context window (Xenova/all-MiniLM-L6-v2 / all-MiniLM-L6-v2 base). */
export const STAGE2_CHUNK_WINDOW_TOKENS = 256;

/** 32-token overlap between consecutive chunks (B1): comfortably exceeds the median
 * train-attack text length (76 chars, well under one window even at the pessimistic
 * 1-char/token ratio), so a short payload straddling a chunk boundary is very likely
 * still fully contained in at least one chunk - at ~12.5% chunk-count overhead versus
 * disjoint windows. */
export const STAGE2_CHUNK_STRIDE_TOKENS = 224;
