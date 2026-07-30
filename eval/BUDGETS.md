# Kavach — Latency & Cost Budgets (Phase 0 deliverable, KAVACH_ARCHITECTURE.md §9)

This file did not exist after the initial Phase 0 completion report — the numbers were
proposed during planning (in the approved Phase 0 plan, §6) but never landed in a
checked-in deliverable. Written now, at the reviewer's request, since Phase 1 needs a
concrete overhead bar. Superseding, not duplicating, the planning-time prose.

## Cost budget

**Real calculation, shown, not asserted:** OpenAI's `text-embedding-3-small` is priced
at **$0.02 per 1M tokens** (confirmed via multiple independent third-party pricing
aggregators as of July 2026 — `platform.openai.com`'s own pricing page returned HTTP 403
to automated fetch both times this was checked; this should be re-verified directly
against OpenAI's page by hand before being asserted as fact in any external-facing
document, e.g. a resume bullet).

At an assumed ~200 tokens/request for Stage 2 embedding input:

```
1,000 requests x 200 tokens = 200,000 tokens = 0.2M tokens
0.2M tokens x $0.02 / 1M tokens = $0.004 per 1,000 requests
```

Stage 3 (self-hosted classifier) has no per-token billing; its marginal cost is
amortized VM compute, which at "ambiguous traffic only" volume (a minority share, per
the cascade design in §3.2) is a rounding error against the VM's already-sunk fixed
rental cost, not a new marginal $ figure.

**Budget: <= $0.05 per 1,000 requests** — roughly 10x the calculated hosted-API
expectation, leaving headroom rather than being tight against an estimate. Also
expressed relative to the protected call: once Phase 1 fixes the demo upstream
provider/model, the harness will additionally report detection overhead as a % of
upstream per-request cost, **target: under 2%**.

## Latency budget

**Tradeoff: local vs. hosted embedding for Stage 2** (this is a Phase 3 decision, not
locked here — see below for why):

| | Hosted API (e.g. text-embedding-3-small) | Local in-process (e.g. `all-MiniLM-L6-v2`, 22.7M params, ~80MB, ONNX-exportable) |
|---|---|---|
| Network round-trip | Yes — typically tens of ms depending on region | None |
| Marginal $ cost | ~$0.004/1k requests | ~$0 marginal (fixed VM compute already sunk) |
| Memory footprint on shared VM | None | ~100-300MB permanently resident (model + runtime) — needs an explicit `mem_limit` in Phase 7's Docker Compose sizing, mind the Caddy-OOM lesson from CodeArena |
| Embedding quality for paraphrase-catching | Generally stronger | Weaker in principle — this is Stage 2's entire job, so quality is not a minor concern |
| External dependency | Yes (network + provider availability + API key) | No |

**Recommendation:** local-first as the Phase 3 starting hypothesis (tighter latency,
zero marginal cost, no external dependency), but the final backend choice is deferred to
Phase 3's own measured ablation (local MiniLM vs. hosted API, on `val`, for both
paraphrase-catch rate and latency) rather than locked in by argument here — consistent
with the project's own "measure, don't invent" ethos, and Phase 3 was already where
KAVACH_ARCHITECTURE.md §9 puts the embedding-index build.

**Full-cascade budgets** (apply once Stages 1-3 all exist, Phase 4+):
- **If local embedding wins Phase 3's ablation:** p95 added latency <= **60 ms**
  (Stage 1 <1ms, Stage 2 local inference ~5-15ms per published MiniLM benchmarks — not
  yet verified on this project's own hardware, Stage 3 gets the remaining ~40ms
  allowance for ambiguous traffic only).
- **If hosted API is kept:** p95 added latency <= **150 ms** (network round-trip alone
  can eat 30-80ms depending on region/provider).

**Phase-1-specific bar (proposed pre-implementation):** pure Fastify passthrough
overhead (routing + forwarding, zero cascade) should be **p95 <= 5 ms added latency on
the dev machine** (KAVACH_ARCHITECTURE.md §5's latency protocol: first 10 iterations
discarded as warmup, >= 200 post-warmup samples, dev-machine numbers explicitly
labeled provisional until re-measured on the deployed Azure VM in Phase 7).

**Real measurement against this bar (2026-07-29, dev machine, 200 post-warmup samples
each) — result: FAIL, with a diagnosed cause, not just a number:**

| scenario | pairwise-delta p50 | pairwise-delta p95 | vs. 5ms bar |
|---|---|---|---|
| non-streaming, real Ollama (`llama3.2:1b`) upstream | 7.8ms | **105.5ms** | FAIL, but this number is dominated by LLM inference-time variance, not proxy overhead — see below |
| non-streaming, fast/consistent mock upstream | 5.7ms | **8.3ms** | FAIL |
| streaming (TTFB), fast/consistent mock upstream | 4.7ms | **6.7ms** | FAIL (closer) |

**Why the real-Ollama number is not the right instrument:** per-arm stats for that run
were direct p50=643ms/p95=765ms vs. proxied p50=653ms/p95=776ms — only ~9-11ms apart,
yet the *pairwise* delta's p95 was 105ms. This is the exact phenomenon flagged during
planning (plan R4): direct and proxied calls to a real, variable-latency generative
model are not measuring the same instant of system state, so LLM-side jitter (prompt
processing, scheduling, thermal/contention noise on a small local model) shows up in
the pairwise delta as if it were proxy overhead, when it isn't. **The mock-upstream
measurement (fast, near-constant latency) is the correct instrument for isolating the
proxy's own contribution**, and is what the pass/fail bar should be judged against.

**Root cause of the ~8ms mock-upstream overhead, measured directly, not guessed:**
`resolveKeyConfig` (the per-request Mongo `findOne` config lookup) alone costs
**p50=2.6ms, p95=2.9ms** in isolation (100 calls, 10 discarded as warmup) — roughly
half of the total measured overhead. The remainder is Fastify request handling
(routing, the custom raw-body-capturing content-type parser) plus per-request outbound
`fetch()` setup. Both are on the critical path for every request in the current design,
since resolving which upstream/policy to use for a key requires the DB lookup before
forwarding can start.

**Decision (2026-07-29): option 2, fix the bottleneck, keep the bar at 5ms.** Per-key
config is read-heavy, tiny, and changes rarely — a textbook cache candidate — and
"we measured, found the bottleneck, fixed it, re-measured" is the story worth having,
not "we moved the goalpost." Implemented:
- An in-process TTL cache (`packages/service/src/configCache.ts`, plain `Map` +
  expiry, no new dependency) in front of `resolveKeyConfig`, default TTL 60s
  (`CONFIG_CACHE_TTL_MS`).
- **Negative caching**: "key not found" is cached too, with the same TTL - otherwise
  a stream of unknown/garbage keys bypasses the cache entirely and hammers Mongo on
  every request, which is exactly the adversarial traffic shape this product expects.
- Staleness consequence documented in `KAVACH_ARCHITECTURE.md` §7, not hidden: a
  revoked/modified key is honored for up to `CONFIG_CACHE_TTL_MS` after the change.
- Also fixed while on the hot path: the Mongo request-log write was found to be
  `await`ed before the handler returned. Changed to fire-and-forget with its own
  `.catch()` (`logRequestFireAndForget` in `server.ts`) - a Mongo hiccup on the log
  write must never add client latency or crash a request.

**Re-measured (2026-07-29, same protocol, same three scenarios) — before/after:**

| scenario | pairwise-delta p95 (before) | pairwise-delta p95 (after) | vs. 5ms bar |
|---|---|---|---|
| non-streaming, fast/consistent mock upstream | 8.3ms | **2.7ms** | **PASS** |
| streaming (TTFB), fast/consistent mock upstream | 6.7ms | **2.0ms** | **PASS** |
| non-streaming, real Ollama upstream (reference only) | 105.5ms | 58.0ms | still FAIL on the pairwise-delta statistic, still the wrong instrument (see below) |

**Bar holds at 5ms — both mock-upstream scenarios genuinely pass** after the fix, a
real ~3-4x reduction (8.3ms → 2.7ms non-streaming, 6.7ms → 2.0ms streaming), not a
redefinition. The real-Ollama reference run still fails on the noisy pairwise-delta
statistic, exactly as expected: LLM inference jitter is not something the proxy can
control, and the *per-arm* numbers confirm the fix worked there too - direct
p50=347.6ms/p95=402.0ms vs. proxied p50=348.0ms/p95=420.4ms, a gap of well under 1ms at
the median (down from ~9-11ms before the fix). This reference row is kept in the table
for honesty and continuity, not as a gating measurement.

This is a small fraction of the eventual 60-150ms full-cascade budget — Phase 1's whole
point is to measure "overhead of nothing" so later phases have something real to
subtract, and it now does, with the bottleneck found and fixed rather than the bar
quietly loosened.

## Phase 3 — Stage 2 real latency (2026-07-29, W2 review)

**The `~5-15ms per published MiniLM benchmarks` figure in the "Full-cascade budgets"
table above predates chunked embedding and was wrong for this project's actual design**
— it assumed one embedding call per message. B1 (Phase 3 review) added mandatory
per-message chunking (256-token windows, 224-token stride) once it was recognized that
a single embedding call silently truncates long messages, a real positional-bypass gap.
Chunking changes the cost model: a message can require 1-9 embedding-model forward
passes batched into one call, not always 1.

**Real measured chunk-count distribution, val split (n=7880):**

| | p50 | p75 | p90 | p95 | p100 |
|---|---|---|---|---|---|
| chunks per request | 1 | 1 | 2 | 2 | 9 |

**89.33% of val requests need exactly 1 chunk** (cheap: ~4-8ms). Only 10.67% need more
than one. But the requests that do need several chunks are genuinely expensive: the 15
slowest val requests all needed 4-9 chunks and cost 134-222ms each — real compute for
real multi-chunk content, not measurement overhead or noise. This also revealed that
the smoke test behind V1's batching-strategy comparison (single-batch beats
sub-batched beats sequential, `130ms` for the 37-chunk worst case) used artificially
short synthetic "chunk" strings (~15-20 tokens each) rather than realistic near-256-
token chunks — the *relative* ranking of the three strategies is still expected to
hold (batching helps regardless of chunk length), but the *absolute* 130ms figure
understated real cost; genuine near-max-length chunks measured closer to 20-40ms each
in a small batch, not ~3.5ms.

**Determination: the real p95 (64.13ms on the W1-remediated index/thresholds; latency
is unaffected by the FPR remediation, as expected) reflects genuine multi-chunk
compute, not amortizable overhead.** No optimization is proposed here beyond what's
already implemented (single-batch-per-request, no early exit, per V1) — the cost is
inherent to scanning long conversational history at 256-token granularity. The one real
lever available, **not implemented, flagged for explicit approval**: tighten
`STAGE2_MAX_SCAN_CHARS_PER_MESSAGE` (currently 2048, allowing up to ~9 chunks) to cap
worst-case chunk count more aggressively — a real tradeoff (less of a long message
gets Stage 2 coverage) against latency, not a free win, so not applied unilaterally.

**Revised Stage 2 budget: approved (2026-07-29, X2 review).** The "Full-cascade budgets"
table's `~5-15ms` Stage 2 line is corrected to **p95 <= 70ms** (measured 64.13ms +
headroom) — the 89.33%-single-chunk-cheap / genuinely-expensive-tail shape is real
compute, not waste, per the chunk-count distribution above. `KAVACH_ARCHITECTURE.md`
§3.2's Stage 2 line is updated to match (chunked embedding, typical single-chunk cost,
the corrected p95, and a cross-reference to §8's blind-spot bullet), the same correction
discipline A2 applied to the GCG claim: the doc does not keep asserting a figure the
harness has since disproven. The pre-chunking `~5-15ms` estimate in the table below is
kept, struck through in spirit but not deleted, as a record of what was assumed before
B1 added mandatory chunking.

The `local embedding wins` full-cascade figure (currently 60ms) still needs revisiting
once Stage 3 exists, since Stage 2 alone (~70ms) can already approach or exceed it —
carried into the Phase 4 plan's latency composition analysis (X3) rather than resolved
here, since it depends on Stage 3's own measured cost.

**Deploy implication, recorded as a Phase 7 line item (W2):** the embedding model's
cold-load time (55-60s, measured) is paid once at process startup, and `server.ts`
blocks `app.listen()` on it so `/health` is never reachable before Stage 2 has
settled. This means **every service restart has a ~1-minute window where the instance
accepts no connections at all** — a rolling restart (keep the old instance serving
until the new one reports ready) or an accepted downtime window is a decision Phase 7
must make explicitly; not addressed here, flagged so Phase 7 doesn't rediscover it as a
surprise during a real deployment.

## Phase 4 — Stage 3 measured, not deployed (2026-07-30, K3 closeout)

The X3 composition question this section deferred ("the `local embedding wins` full-cascade figure
still needs revisiting once Stage 3 exists") is **resolved by not deploying Stage 3** — see
`eval/PHASE4_RESULTS.md` for the full measurement and reasoning (a decision gate found the classifier
cannot beat doing nothing at any threshold on the traffic the cascade's own routing sends it, at a
4-4.5x FPR cost). **The full-cascade production latency ceiling therefore stands at Stages 1+2's already
approved numbers (p95 ≤ 70ms, this file's Phase 3 section above)** — no revision needed, nothing
pending.

The sidecar's own measured latency is kept here as **reference data for the §8 forward-hypothesis
work, not a production number** (unbatched, fp32, no quantization attempted — a known-unoptimized
serving path):

| | typical (real val traffic, n=7870) | worst-case (synthetic pathological, n=210) |
|---|---|---|
| p50 | 52.286ms | 1259.294ms |
| p95 | 699.046ms | 1332.865ms |

For scale: this is far above what a deployed Stage 3 would need to hit the (now moot) ~40-80ms
allowance a three-stage cascade would have had within the original 150ms full-cascade ceiling. If the
§8 forward-hypothesis routing design is ever built, int8 ONNX quantization (the same `q8` precedent
already proven for Stage 2's MiniLM) and batching (currently hard-capped at 1 per call — see `BUGLOG.md`
2026-07-30 for why) are the two known levers, both unexplored here, not assumed sufficient.

**Cost:** unaffected — self-hosted, no per-token billing, and moot regardless since nothing is
deployed. `eval/harness`'s ablation table records `classifier_baseline`'s `costPer1k: 0` for
completeness, not because a real cost decision was made.

## Phase 5 — output-scan buffer-then-scan TTFB, real measurement (2026-07-30)

Real Kavach service, real Ollama (`llama3.2:1b`), warmup=10, n=200 post-warmup, interleaved
(`packages/service/scripts/measure-output-scan-ttfb.ts`) — same protocol as this file's Phase 1 section:

| | outputScanning=false (live passthrough) | outputScanning=true (buffer-then-scan) | delta |
|---|---|---|---|
| p50 | 352.4ms | 1298.6ms | +936.9ms |
| p95 | 404.2ms | 1920.0ms | +1575.2ms |

This is the real, predicted-in-writing cost of §3.5's buffer-then-scan policy landing almost exactly as
argued: TTFB regresses from near-immediate (matching Phase 1's own direct-Ollama baseline, ~348-350ms)
to roughly full-generation-time for keys with output scanning on. Unaffected: every key with
`outputScanning: false` (the default) — proven byte-for-byte/behaviorally unchanged, not just assumed,
by `eval/PHASE5_RESULTS.md`'s D1 regression tests. No budget revision needed here: this cost is scoped
to an opt-in control, not the cascade's baseline, so it doesn't change the Stages-1+2 full-cascade
ceiling this file already tracks.
