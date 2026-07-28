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

**Phase-1-specific bar (new — this is what Phase 1's acceptance criterion is actually
measured against, since Phase 1 has no detection stages at all yet):** pure Fastify
passthrough overhead (routing + forwarding, zero cascade) should be **p95 <= 5 ms
added latency on the dev machine** (KAVACH_ARCHITECTURE.md §5's latency protocol:
first 10 iterations discarded as warmup, >= 200 post-warmup samples, dev-machine
numbers explicitly labeled provisional until re-measured on the deployed Azure VM in
Phase 7). This is a small fraction of the eventual 60-150ms full-cascade budget,
appropriate for a phase that adds no detection work at all — Phase 1's whole point is
to measure "overhead of nothing" so later phases have something to subtract.
