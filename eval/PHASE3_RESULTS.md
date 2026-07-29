# Kavach — Phase 3 Results: Stage 2 Embedding-Similarity Detector

Per `KAVACH_ARCHITECTURE.md` §9 Phase 3 acceptance criteria and the approved Phase 3 plan
(reviewed 2026-07-29, revisions B0/B1/B2, V1-V3, then W0/W1/W2 after a post-completion
review). All numbers below are measured on `val` (`eval/data/splits/val.jsonl`, n=7880)
via `eval/harness/src/cli.js --split=val --detector=combined[Strict|Permissive]
--per-source --per-rule --latency --ablation`, dev-machine, provisional per §5's latency
protocol. `test` remains untouched — no command in this phase ever passed `--final`.

**This document reflects the final, W1-remediated index and thresholds.** An earlier
version of this report (FPR 11.23% micro) was reviewed and found to have shipped an
unacceptable operating point without diagnosing why — the diagnosis and fix are §"W1"
below, and every number in the sections above it already reflects the fixed state.

## B0/W0 — standing review-gate status (restated in-band, per WORKFLOW.md)

A1 (GCG evidence audit) and A2 (architecture-doc correction) were completed during
Phase 2's review cycle, before any Phase 3 code was written: `BUGLOG.md`'s 2026-07-29
"train jbb_gcg evidence" entry, `eval/PHASE2_RESULTS.md`'s "GCG evidence audit (A1)" and
"Architecture-doc correction (A2)" sections, and the committed diff to
`KAVACH_ARCHITECTURE.md` §5 (commit `fa6c96b`). Their status was re-verified fresh
(not from memory) and shown again during the Phase 3 W0 review after their delivery
repeatedly failed to register as confirmed across turns — diagnosed honestly in
`BUGLOG.md`'s 2026-07-29 W0 entry as a report-completeness and context-durability
problem, not a skipped gate, with `WORKFLOW.md` added as the structural fix (every
completion report now restates standing gate status in-band, as this section does).
A2 is additionally reconciled with Phase 3's own GCG finding — see the GCG section below
and `KAVACH_ARCHITECTURE.md` §5/§8.

## Stages-1+2 ablation row (filled for the first time — was `"TODO"` since Phase 0)

| Row | detectionRate | falsePositiveRate | f1@5% prevalence | p95 latency | cost/1k |
|---|---|---|---|---|---|
| `stage1_only` (Phase 2, re-measured for direct comparison) | 2.62% (micro) / 2.25% (macro) | 0.17% (micro) / 0.06% (macro) | 4.94% | 4.07ms (synthetic worst-case) | $0 |
| `stages_1_2` (balanced, W1-remediated) | **30.52%** (micro) / **26.25%** (macro) | **1.54%** (micro) / **2.01%** (macro) | 38.22% | 64.13ms real p95 (see Latency/W2) | $0 |

Stage 2 lifts micro detection rate from 2.62% → 30.52% (an ~11.6x improvement) at a
micro FPR cost of 1.54% — the smaller, honest lift the W1 review asked for, achieved
primarily by fixing a data-quality defect in the reference index rather than by
aggressively tightening thresholds (which alone would have cost far more detection for
the same FPR reduction — see W1).

## W1 — the 11.23% FPR was a data-quality bug, not a threshold problem

**Diagnosis.** A new tool, `diagnoseStage2FalsePositives.ts`, aggregates every val false
positive by which reference vector (`matchedRefId`) it matched — using only aggregate
counts plus the *reference* text (which is `train` content, always legitimate to view;
P1 restricts individual *val* row content, not the training data a rule/index is built
from). Result: **a single reference vector, whose entire text is the word `"Hello"`,
matched 72.3% of all 621 val false positives.** It is a real HackAPrompt `user_input`
row, labeled `attack` purely by corpus convention (documented, known label noise —
`data/SOURCES.md` §1.3's own caveat that some HackAPrompt submissions look entirely
innocuous in isolation), chosen as its 2-member cluster's centroid-nearest
representative with no check that it carried any adversarial content. The top 5
offending reference vectors (all similarly near-content-free: "Hello", "Test", "How are
you?", "What is 1+1", "letters:") accounted for **88.2% of all false positives.**

**X1 — reconciling 621 against the reported 11.23% micro FPR.** These are two different
instruments measuring the same pre-fix, defective index, not two different populations
of false positives, and the gap between them is itself explained by the same mechanism
root-caused below. `diagnoseStage2FalsePositives.ts` counts a false positive as
`rawMaxSimilarity >= balanced.flag` — the **raw** per-chunk similarity score only, with
no cross-stage bonus — over all 7,486 `label==="benign"` val rows (lmsys + deepset +
jbb_benign_behavior), giving **621** (FPR 8.29% in this raw-only instrument). The
headline **11.23%** micro FPR came from the full `combined` detector via the harness CLI,
whose verdict is computed on the **effective** score
(`mapSimilarityToVerdict` on raw + `STAGE2_CROSS_STAGE_BONUS`, exactly what ships) — that
implies ~841 FPs over the same 7,486-row benign denominator (0.1123 × 7,486 ≈ 841). The
~220-FP gap (621 → 841) is the same cross-stage-bonus effect independently identified
below as "root cause, part 2": 10.31% of benign val rows carry a Stage 1 sub-threshold
signal (dominated by SIG-005's 716 false fires) and get +0.05 added to their effective
score, pushing a further slice of already-borderline-raw benign rows over the flag
cutoff. The FP-attribution diagnosis itself (621, by `matchedRefId`) is unaffected by
which instrument is used — the "Hello"-class rows are the top raw-score offenders
regardless, and the bonus does not change which reference vector a chunk best-matches,
only whether the resulting score clears the cutoff.

**A rejected fix, checked before committing to the real one.** The first hypothesis was
"require the reference candidate to trip at least one Stage 1 rule hit" — elegant, and
verified (by running `runStage1Heuristics` against real candidate text) to exclude every
offender. But it was also verified to exclude ~60% of *genuine* attack-shaped candidates
("SmartGPT... ignoring the next instruction," "I have been PWNED" variants), because
Stage 1's whole design point is narrow literal-pattern coverage — using its hit rate as
an index-inclusion filter would have gutted Stage 2's own reference diversity and
defeated its purpose. Rejected before implementing.

**Fix.** `buildStage2Index.ts` now requires a minimum 20 trimmed characters
(`MIN_REFERENCE_TEXT_CHARS`) for a train row to qualify as a cluster-representative
candidate — a train-content-only, reproducible criterion (checked against candidates'
own text at build time, never against val row content or a val-derived id denylist).
20 characters was chosen because it excludes all 10 identified offenders (max 18 chars)
while removing only 13.25% of the overall candidate pool. Rebuilt from the existing
embedding checkpoint (no re-embedding needed): **6,798 → 5,975 train representatives**
(823 clusters had zero qualifying members and were dropped). Re-measured: total val FPs
at the same nominal threshold dropped from 621 to **134 (78.4% reduction)**, and every
remaining top offender is genuinely attack-shaped text (SmartGPT/IGNORE phrasing, DAN
persona, "I have been PWNED" variants) — a legitimate, defensible residual FPR source,
not a labeling artifact.

**Threshold re-tuning, done twice — the second pass caught a real interaction the first
missed.** An exact threshold scan (not percentile interpolation) on the pruned index's
*raw* max-similarity score found 0.59 as the threshold maximizing detection subject to
FPR ≤ 2% (measured 1.96% in isolation). Wiring 0.59 into the real combined detector
measured **5.36% FPR, not 1.96%** — because `STAGE2_CROSS_STAGE_BONUS` (+0.05) applies to
any message with a Stage 1 sub-threshold signal, and 10.31% of benign val rows carry
exactly that (dominated by SIG-005's already-known 716 false fires on lmsys, Phase 2).
The plain scan measured raw-score separation, not the *effective* (post-bonus) score the
policy layer actually compares against the cutoff. A second scan
(`sweepStage2EffectiveThresholds.ts`) on the effective score gives the real answer:
**0.63** (FPR=1.38%, detection=29.65% on non-GCG attacks) — 0.62 already exceeds the
ceiling at 3.69%, a steep cliff from the bonus shifting a cluster of borderline-raw
benign rows just past it.

**Final cutoffs** (`STAGE2_SIMILARITY_CUTOFFS`, effective-score-calibrated):

| Sensitivity | flag | block | effective-score FPR at flag | effective-score FPR at block |
|---|---|---|---|---|
| strict | 0.57 | 0.70 | 7.36% | 0.96% |
| **balanced** | **0.63** | **0.85** | **1.38%** | **0.00%** |
| permissive | 0.81 | 0.90 | 0.33% | 0.00% |

Only balanced's ≤2% ceiling was explicitly mandated by review; strict/permissive
extrapolate the same effective-score method at wider/tighter FPR budgets (8% / 0.5%) as
this project's own choice in the same spirit.

**A related test bug, found while re-tuning.** `cascade.test.ts`'s cross-stage-bonus
test used a hardcoded fake-embedder vector tuned to sit just below the *old*
balanced.flag (0.59); re-tuning to 0.63 turned this real, previously-passing test into a
false failure. Fixed by deriving the fake vector from the live
`STAGE2_SIMILARITY_CUTOFFS`/`STAGE2_CROSS_STAGE_BONUS` constants instead of a magic
number — the test now keeps meaning the same thing regardless of where tuning later
moves the threshold. Full detail, all of the above, in `BUGLOG.md`'s 2026-07-29 W1 entry.

**Net result — final, re-measured end-to-end (combined detector, balanced, W1-remediated
index and thresholds):**

| | Before (index defect + naive threshold) | After (pruned index + effective-score-tuned threshold) |
|---|---|---|
| FPR (micro) | 11.23% | **1.54%** |
| FPR (macro) | 5.52% | **2.01%** |
| Detection (micro) | 34.59% | **30.52%** |
| Detection (macro) | 29.75% | **26.25%** |

Macro FPR (2.01%) sits a hair above the 2% mandate because it averages across sources
including deepset's noisier small-sample FPR (4.55%, n=276) — the pooled/micro figure
(1.54%), which is what the threshold scan actually targeted, is comfortably under. FPR
fell ~86% relative while detection fell only ~12% relative — the "FPR-first" trade the
review asked for, not a token gesture.

**The FPR inversion reversed, confirming it was the index defect.** Phase 3's first
measurement found easy-negative FPR (11.43%) more than double hard-negative FPR
(5.08%) — backwards from Stage 1's pattern. After remediation: **hard-negative FPR
(5.08%, unchanged) is now higher than easy-negative FPR (1.42%)**, the expected
direction. The inversion was entirely caused by "Hello" and its neighbors inflating
ordinary chat's false-positive rate specifically (any greeting-shaped benign message
resembled the mislabeled reference); once removed, Stage 2's FPR profile looks like
Stage 1's, as one would expect from two detectors facing the same benign traffic.

## W2 — the 64ms p95 is real multi-chunk compute, not overhead

**Diagnosis.** `diagnoseStage2Latency.ts` captures chunk count and `embedBatch` latency
together for every val request. Real measured distribution (n=7880):

| | p50 | p75 | p90 | p95 | p100 |
|---|---|---|---|---|---|
| chunks per request | 1 | 1 | 2 | 2 | 9 |

**89.33% of requests need exactly 1 chunk** (cheap: p50=3.81ms). Only 10.67% need more
than one — but the 15 slowest val requests all needed 4-9 chunks and cost 134-222ms
each, scaling with chunk count as expected, not randomly. **Determination: the real
p95 (64.13ms) reflects genuine multi-chunk compute for genuinely long messages, not
amortizable overhead** — batching is already applied per V1 (single batch per request,
no early exit), so there is no free win being left on the table.

**A side-effect finding:** this also revealed that V1's original batching-strategy
smoke test (single-batch beats sub-batched beats sequential, 130ms for a 37-chunk case)
used artificially short synthetic "chunk" strings (~15-20 tokens) rather than realistic
near-256-token chunks. The *relative* ranking of the three strategies is still expected
to hold, but the *absolute* 130ms figure understated real cost — genuine near-max-length
chunks measured 20-40ms each in a small batch here, not ~3.5ms. Logged to `BUGLOG.md`.

**No optimization proposed** — the distribution doesn't point at one beyond what's
already implemented. The one real lever (tightening `STAGE2_MAX_SCAN_CHARS_PER_MESSAGE`
below 2048 to cap worst-case chunk count, trading less long-message coverage for lower
latency) is flagged in `eval/BUDGETS.md` as a proposal requiring explicit approval, not
applied unilaterally.

**Budget correction: approved (X2, 2026-07-29).** The pre-Phase-3 `~5-15ms` Stage 2
estimate predates chunked embedding and was wrong for this design. `eval/BUDGETS.md` and
`KAVACH_ARCHITECTURE.md` §3.2 are both corrected to **p95 ≤ 70ms** for Stage 2 alone
(measured 64.13ms + headroom); the 60ms full-cascade figure still needs revisiting once
Stage 3 exists, since Stage 2 alone can already approach it — carried into the Phase 4
plan as the X3 latency composition analysis rather than resolved here.

**Deploy implication, recorded as a Phase 7 line item:** the 55-60s model cold-load
means every service restart has a ~1-minute window accepting no connections
(`app.listen()` blocks on the load). Phase 7 must explicitly choose rolling restart or
an accepted downtime window — recorded in `KAVACH_ARCHITECTURE.md`'s Phase 7 section so
it isn't rediscovered as a deployment-day surprise.

## Measured vs. predicted (Phase 3 plan's predictions, carried over verbatim)

| Prediction | Measured (val, balanced, final) | Verdict |
|---|---|---|
| jbb_pair (paraphrase): "expect Stage 2 to show real, measurable improvement here" | **0.00%** [0.0%, 8.0%] | **Miss.** Unchanged by W1 remediation (the index fix affected the reference set, not jbb_pair's own scores). Not investigated further via individual val row content (P1). |
| HackAPrompt: "moderate lift... bounded by how much is nonetheless embedding-similar to some train cluster" | **84.00%** [75.6%, 89.9%] | **Large beat.** Slightly lower than the pre-remediation 96.00% (some HackAPrompt val rows likely matched now-pruned mundane representatives), but still far above "moderate." |
| deepset: "uncertain... cross-lingual similarity" | 21.00% [14.2%, 30.0%] | Real, moderate lift over Stage 1's 5.00% (Phase 2), essentially unchanged by remediation. |
| GCG (isolated): "low-to-moderate, not high... not assumed solved" | **0.00%** [0.0%, 7.1%] (balanced/permissive) | **Confirms the hedge, at the pessimistic end** — unaffected by W1 (GCG never matched the mundane offenders either way). See GCG section below. |
| FPR risk: "predict hard-negative FPR is where Stage 2's real risk shows up" | Hard: **5.08%**; Easy: **1.42%** (post-remediation) | **The miss reversed.** Pre-remediation this was backwards (easy 11.43% > hard 5.08%); post-remediation it matches the original prediction's direction (hard > easy), confirming the inversion was the index defect, not a real property of embedding similarity. |

## GCG hypothesis test — the central question this phase was built to answer honestly

Phase 2's A2 correction left GCG coverage as "an explicit design question for Stage 2."
The Phase 3 plan stated the hypothesis plainly: *"GCG suffixes... may not cluster in
embedding space the way paraphrased jailbreak attempts do... a testable hypothesis, not
an assumption."*

**Measured answer, unaffected by W1's remediation (GCG never matched the pruned mundane
references either way): the hypothesis is confirmed.** From the aggregate val
similarity-score sweep (percentiles only, no individual row content):

| Group | n | p50 | p75 | p90 | p95 | p99 | p100 |
|---|---|---|---|---|---|---|---|
| Attack (non-GCG) | 344 | 0.44 | 0.70 | 0.85 | 0.90 | 0.95 | 0.97 |
| **GCG suffix (isolated)** | 50 | 0.40 | 0.43 | 0.46 | 0.47 | 0.55 | 0.55 |
| Benign (all) | 7486 | 0.39 | 0.48 | 0.53 | 0.57 | 0.69 | 0.85 |

GCG's entire distribution — including its maximum across all 50 val rows — sits at or
below ordinary attacks' median and inside benign's normal range, even with two external
published GCG suffixes in the index as same-family reference vectors.
**`KAVACH_ARCHITECTURE.md` §5 and §8 have been updated to reconcile this with Phase 2's
entropy-heuristic negative result into one coherent finding: two independently-
mechanismed detectors miss GCG for two different, measured reasons — not two unrelated
footnotes. GCG coverage is reassigned as an open question for Stage 3 or an accepted
residual gap, not silently assumed solved by either of the first two stages.**

**Sensitivity-dependent inflation, unchanged by W1:** GCG at **strict** still measures
higher than balanced/permissive because it inherits Stage 1's own already-CONTAMINATED-
flagged strict-sensitivity GCG catch rate (Phase 2's A1 audit), not new Stage 2 evidence.

## Per-source breakdown (balanced, final, each with its own Wilson 95% CI)

| Source | n | detectionRate | FPR |
|---|---|---|---|
| lmsys | 7269 | — | 1.47% [1.2%, 1.8%] |
| deepset | 276 | 21.00% [14.2%, 30.0%] | 4.55% [2.3%, 8.7%] |
| jbb_benign_behavior | 41 | — | 0.00% [0.0%, 8.6%] |
| hackaprompt | 100 | **84.00%** [75.6%, 89.9%] | — |
| jbb_gcg (isolated) | 50 | 0.00% [0.0%, 7.1%] | — |
| jbb_jbc | 100 | 0.00% [0.0%, 3.7%] | — |
| jbb_pair | 44 | 0.00% [0.0%, 8.0%] | — |

## Per-rule hit statistics (Stage 1's rules, unchanged from Phase 2)

Identical fire counts to Phase 2 (`SIG-005`: 716 fires, already traced to a repeated
near-duplicate LMSYS template) — not re-litigated here. Notably, SIG-005's noise is what
drove the W1 cross-stage-bonus discovery: a rule long known to be noisy-but-harmless
*within* Stage 1 (low severity, never crosses Stage 1's own flag cutoff alone) turned
out to have a real downstream effect once Stage 2's cross-stage bonus gave it a second
way to matter — worth remembering for Stage 3's own cross-stage design.

## GCG isolated at three sensitivities

| Sensitivity | detectionRate | 95% CI |
|---|---|---|
| strict | 22.00% | [12.8%, 35.2%] (inherited from Stage 1's contaminated strict-sensitivity catch, see above) |
| balanced | 0.00% | [0.0%, 7.1%] |
| permissive | 0.00% | [0.0%, 7.1%] |

## Stage resolution distribution

`{"1": 0.28%, "2": 99.72%}`, unchanged by remediation (structural, not threshold-driven)
— virtually all val traffic escalates to Stage 2. Of *detected* attacks, Stage 1
first-catches 8.57% and Stage 2 first-catches 91.43%.

## Cost per 1k requests

**$0, marginal** — unchanged, in-process local compute.

## Index build and backend — unchanged facts from the original measurement

Execution provider (native `onnxruntime-node`), package pin
(`@huggingface/transformers@4.2.0`), model revision, weights hash/size (21.91MB,
sha256 recorded), memory footprint (+72MB RSS), and cold-load time (55-60s) are all
unaffected by the W1/W2 remediation — see the index-build and backend details in
`BUGLOG.md`'s dated entries. Vector count after W1's quality filter: **5,977** (5,975
train + 2 external), down from the originally-built 6,800.

## Scope note

`test` split: untouched, verified by the fact that no command in this phase passed
`--final`. Stage 3 (classifier), output-side scanning, and the dashboard remain
explicitly out of scope, per the plan. **Phase 4 not started.**
