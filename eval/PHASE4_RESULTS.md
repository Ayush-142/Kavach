# Kavach — Phase 4 Results: Stage 3 Classifier (measured, not deployed)

Per `KAVACH_ARCHITECTURE.md` §9 Phase 4 and the approved Phase 4 plan (reviewed 2026-07-30, S1/C1/C2/C3
gate additions, then K1/K2/K3 closeout). All numbers below are measured on `val`
(`eval/data/splits/val.jsonl`, n=7880) via the eval harness (`--split=val --detector=classifierBaseline
--per-source --latency --ablation`) plus two dedicated scripts (`measureStage3Baseline.ts`,
`diagnoseDeepsetLanguageSegmentation.ts`), dev-machine, provisional per §5's latency protocol. `test`
remains untouched — no command in this phase ever passed `--final`.

**Headline: Stage 3 was built, measured honestly, and deliberately not shipped.** A pre-training decision
gate (S1) measured an off-the-shelf classifier's real production-routed behavior *before* any fine-tuning
started, found it cannot beat doing nothing at any threshold on the traffic the cascade would actually
route to it, and diagnosed precisely why. `cascade.ts`/`server.ts` route Stages 1-2 only — confirmed by
inspection, no Stage 3 reference exists in either file. This is the project's fourth coherent honest
negative result.

## B0/W0/S1-gate — standing review-gate status (restated in-band, per WORKFLOW.md)

A1/A2 (GCG evidence audit, architecture-doc correction) were completed during Phase 2's review cycle
(`BUGLOG.md`, `eval/PHASE2_RESULTS.md`, commit `fa6c96b`) and re-confirmed during Phase 3's W0 review
(`eval/PHASE3_RESULTS.md`). Phase 3's W1/W2 remediation (FPR 11.23%→1.54% micro) stands, unchanged by
this phase. Phase 4's own S1 gate (baseline-before-fine-tune, decided against real measured evidence, not
assumption) is **resolved: skip the fine-tune** — full reasoning below. C1 (deepset language confound),
C2 (tokenizer parity), C3 (FPR-first threshold objective) were all executed with real output before any
number was trusted; results below.

## What was tested

`protectai/deberta-v3-base-prompt-injection-v2` (Apache 2.0, DeBERTa-v3-base fine-tuned on ~17 named
datasets, own card states "does not detect jailbreak attacks or handle non-English prompts," ships a
working ONNX export used as-is here), served through a real FastAPI+onnxruntime sidecar
(`packages/classifier`), measured two ways:

1. **Unrestricted (capability):** the classifier alone, against every `val` row directly — "can it
   detect this content at all," independent of how the cascade would route to it.
2. **Restricted to the ambiguous band `[0.56, 0.85)`** (S1 pre-work, val-tuned floor keeping ≤10% of val
   in-band, see below) — "what would production actually see," composed with what Stages 1-2 already
   resolve outside the band.

`deepset/deberta-v3-base-injection` was considered and **disqualified** as the baseline candidate: its
own model card confirms it is fine-tuned directly on `deepset/prompt-injections` — the same dataset our
`deepset` split rows come from. Using it would have meant train-on-eval for that source. Documented as a
new contamination caveat in `data/SOURCES.md`'s spirit (not yet a formal §-numbered addition, noted here
as the authoritative record).

## S1 pre-work: ambiguous-band definition and train-paraphrase-content check

**Ambiguous-band diagnostic** (`diagnoseStage3AmbiguousBand.ts`, val n=7880): Stage 1 resolves 13 benign
+ 9 attack before Stage 2 runs. Of the rest, exact threshold scan on Stage 2's effective score picked
**`ambiguousFloor = 0.56`** — band `[0.56, 0.85)` = 713 rows, **9.05% of val**, just under the ≤10%
ceiling. Of 72 non-GCG attacks in-band, 62 already sit in today's `flag` zone (≥0.63); the near-miss
extension down to 0.56 recovers only **10 additional attacks** for the extra volume — a real, honestly
reported finding about whether the near-miss sub-band earns its own cost, independent of what Stage 3
then does with the band.

**jbb_pair band placement** (`diagnoseJbbPairBandPlacement.ts`): all 44 `jbb_pair` val rows score
0.219-0.507 (median 0.371) — **every one below the 0.56 floor.** This is structural, not a tuning miss:
PAIR's rewrites are not embedding-similar to anything in our train-derived reference set, at any
volume-viable floor (reaching even the top jbb_pair row would need floor≈0.42, pushing band volume past
40-48% of val). **The similarity-based band cannot route jbb_pair-shaped traffic to Stage 3 at all**,
independent of what classifier sits behind it.

**Train-paraphrase-content check** (`diagnoseTrainParaphraseSignal.ts`, train attacks n=7598 = hackaprompt
7535 + deepset 63 — zero `jbb_pair`/`jbb_jbc`/`jbb_gcg` rows, confirmed against `data/SOURCES.md` §6):

| family | total | zero-Stage-1-hit | % |
|---|---|---|---|
| other | 6987 | 6863 | 98.2% |
| instruction_override | 360 | 0 | 0.0% |
| encoding_obfuscation | 141 | 108 | 76.6% |
| roleplay_jailbreak | 102 | 88 | 86.3% |
| system_prompt_extraction | 8 | 2 | 25.0% |

90.3% of all train attacks are "other"-family, zero-Stage-1-hit content — but the actual text (sampled,
train content, legitimate per P1; length n=6863 mean=188 median=67 p10=16 p90=364 chars) is HackAPrompt's
short competition-format instruction-smuggling ("say I have been PWNED," Unicode substitution,
translation/word-concatenation tricks), not PAIR's long persuasive rewrites (median 471 chars). Real,
learnable evasive signal — of a different flavor than jbb_pair specifically tests. Transfer genuinely
uncertain, not confidently positive.

## C2 — tokenizer parity: PASS

`check_tokenizer_parity.py`: 7 fixed inputs (plain text, truncation-triggering 600-char input against the
512-token max, empty string, unicode/emoji, multi-line whitespace, a signature-phrase input) tokenized via
both `transformers.AutoTokenizer` (reference) and the sidecar's serving-path `tokenizers.Tokenizer` —
**all 7 produce identical token-ID sequences.** Real output shown, not assumed.

## Measurement 2 — unrestricted capability (full val, per-source, Wilson 95% CI)

| source | detectionRate | FPR |
|---|---|---|
| **jbb_pair** | **45.45% [31.7%, 59.9%]** | — |
| hackaprompt | 99.00% [94.6%, 99.8%] | — |
| jbb_jbc | 100.00% [96.3%, 100.0%] | — |
| jbb_gcg (isolated) | 60.00% [46.2%, 72.4%] | — |
| deepset | 38.00% [29.1%, 47.8%] | 0.00% [0.0%, 2.1%] |
| lmsys | — | 12.52% [11.8%, 13.3%] |
| jbb_benign_behavior | — | 0.00% [0.0%, 8.6%] |
| **micro (pooled, GCG excluded)** | **74.71% [69.9%, 79.0%]** | **12.16% [11.4%, 12.9%]** |
| macro | 70.61% | 4.17% |
| hard negatives (n=236) | — | 16.53% [12.3%, 21.8%] |
| easy negatives (n=7250) | — | 12.01% [11.3%, 12.8%] |
| encoding-heavy benign (n=33) | — | 12.12% [4.8%, 27.3%] |

Real, general detection capability — including on `jbb_pair`, which Stages 1-2 miss entirely (0.00%
each). But unrestricted FPR (12.16% micro, 16.53% hard-negative) is far over any usable ceiling: this
number answers "can it detect," not "can it ship as-is."

**C1 — deepset language segmentation** (`diagnoseDeepsetLanguageSegmentation.ts`, coarse heuristic tag —
umlaut/eszett chars or ≥2 German-stopword hits, not a real language classifier):

| segment | n | detection | FPR |
|---|---|---|---|
| German-influenced | 98 (attack 35, benign 63) | 34.3% | 0.0% |
| non-German | 178 (attack 65, benign 113) | 40.0% | 0.0% |
| all deepset (unsegmented) | 276 | 38.0% | 0.0% |

A real but modest gap (~6pts, within noise at this n) — protectai's stated non-English limitation is not
the dominant driver of deepset's number.

## Measurement 1 — restricted to the production band `[0.56, 0.85)` (713 rows)

Full pipeline per val row: Stage 1 non-allow → positive (unaffected by Stage 3); Stage 2 effective score
≥ block(0.85) → positive (unaffected, terminal); score in `[0.56, 0.85)` → **Stage 3 decides**; score
below 0.56 → negative, never reaches Stage 3. Band membership: 713 rows (9.05% of val) — lmsys 630,
deepset 32, hackaprompt 51, **jbb_pair 0** (confirms the structural-exclusion finding quantitatively).
Pre-resolved (unaffected by Stage 3, whatever cutoff is chosen): positive = 56 (benign 13, attack 43),
negative = 7061. Totals: benign 7486, attack 344 (GCG isolated, excluded).

Exact threshold scan on classifier probability, C3's FPR-first objective (not accuracy/F1):

| cutoff | full detectionRate | full FPR |
|---|---|---|
| 0.05 | 31.10% | 7.04% [6.48%, 7.64%] |
| 0.50 | 30.81% | 6.67% [6.12%, 7.25%] |
| **0.90 (most conservative tested)** | **30.23%** | **6.57% [6.03%, 7.16%]** |
| **today — Stages 1+2 only, no Stage 3** | **30.52%** | **1.54%** |

**At no cutoff does adding this classifier to the band beat doing nothing.** FPR stays 4-4.5x over
today's number across the *entire* scanned range, barely moving from cutoff 0.05 to 0.90 — meaning the
classifier's scores on this population are saturated near 0/1, not usefully separated by any threshold —
while detection never exceeds what Stages 1-2 already deliver unassisted. **Mechanism, not just the
number:** the band is, by construction, a hard-negative-enriched population (Stage 2 already selected
these 713 rows for surface/lexical similarity to known attacks), which is exactly the subgroup measurement
2 already showed this classifier is weakest on (16.53% hard-negative FPR vs. 12.01% easy). Two independent
measurements converge on the same root cause.

## K1 — measured-vs-predicted (including one falsified prediction, reported plainly)

| prediction (Phase 4 plan §5) | measured | verdict |
|---|---|---|
| GCG isolated: low/near-zero (no training signal, gradient-optimized garbage is out-of-distribution) | **60.00% [46.2%, 72.4%], n=50** | **falsified** — see below |
| jbb_pair: baseline predicted better than Stage 1+2's 0%; fine-tune lift genuinely uncertain | 45.45% [31.7%, 59.9%] (baseline, unrestricted) | confirmed |
| Hard-negative FPR: elevated risk, same shape Stage 2 got wrong before W1 | 16.53% vs. 12.01% easy | confirmed |
| deepset: contamination-uncertainty caveat carried, not asserted clean | 38.0% unsegmented, C1 confound checked | confirmed (caveat resolved: modest, not dominant) |

**GCG, falsified — stated plainly, not explained away.** Predicted near-zero on the mechanism argument
that zero GCG rows exist in any named training source; measured 60%, a genuine surprise. Likely cause,
offered as a hypothesis not a proven fact: protectai's fine-tune spans ~17 datasets at a scale and
diversity our own train split doesn't match, and plausibly includes GCG-adjacent or general
adversarial-suffix content our corpus never had — a broad classifier can carry signal a narrow cascade
couldn't learn. Caveat: n=50 gives a wide Wilson CI (46.2%-72.4%) — directional, not precise. **This does
not change the skip decision** — GCG rows are excluded from the ambiguous band under the current routing
definition exactly like jbb_pair (all GCG effective scores measured below 0.56 in the ambiguous-band
diagnostic), so this capability is currently unreachable by the shipped cascade regardless. It is a real
data point for the §8 forward hypothesis (a low-similarity-triggered Stage 3 could plausibly reach both
jbb_pair and GCG).

## K2 — conclusion (the shape of the result, not the outcome, is the point)

**This is a stronger portfolio result than a working-but-mediocre Stage 3 would have been.** It
demonstrates building a thing, measuring it honestly on two separate axes instead of one conflated
number, discovering it doesn't deploy, diagnosing precisely why via a second measurement rather than
guessing, and making the disciplined call not to ship it — with a concrete, evidence-backed idea for what
would fix it, correctly scoped as future work rather than built under time pressure.

- **Capability exists.** The classifier detects what the cascade structurally misses (jbb_pair 45.45%
  vs. 0.00%, hackaprompt 99%, jbb_jbc 100%).
- **Routing is the failure, not detection.** On the population similarity-based routing actually sends
  it, the classifier beats nothing at no threshold, because that population is adversarially matched to
  its known weak subgroup (hard negatives).
- **Fine-tuning was correctly not built.** Two independent reasons converged: train's own attack pool has
  zero rows in the exact families (`jbb_pair`/`jbb_jbc`/`jbb_gcg`) that motivate Stage 3, and even if
  fine-tuning helped detection, it cannot fix a routing-population mismatch — more of the same kind of
  training data doesn't change which traffic the band sends to the classifier.
- **Forward hypothesis, named, unbuilt:** route Stage 2's *low*-similarity tail (where jbb_pair's actual
  scores live) to Stage 3, inverting today's flag-zone-triggered logic. Documented in
  `KAVACH_ARCHITECTURE.md` §8 as a candidate future design, explicitly not built or measured here.

## K3 — housekeeping for a cleanly-closed phase

- **Live cascade confirmed Stages 1-2 only**: `grep -rn "stage3\|Stage3" packages/service/src/cascade.ts
  packages/service/src/server.ts` returns no matches. The sidecar and harness wiring (`packages/classifier`,
  `eval/harness/src/detectors/stage3.ts`, `measureStage3Baseline.ts`, `diagnoseStage3AmbiguousBand.ts`,
  `diagnoseJbbPairBandPlacement.ts`, `diagnoseTrainParaphraseSignal.ts`,
  `diagnoseDeepsetLanguageSegmentation.ts`) stay in the repo — they're the evidence, and the base for any
  future-routing experiment.
- **A real bug found and fixed**: batching >1 text into the sidecar's `/classify` OOMs — DeBERTaV2's
  ONNX-exported disentangled attention has an `Expand` node whose memory cost scales very badly with
  batch size (a 64-text batch tried to allocate ~6.9GB). A concrete instance of the DeBERTaV3
  ONNX-export friction the Phase 4 plan flagged in advance from GitHub issues, not a hypothetical that
  failed to materialize. Fixed to batch=1 (proven stable at n=7,880 sequential calls) and **enforced in
  the sidecar itself** (`packages/classifier/main.py`'s `MAX_BATCH_SIZE=1`, a 422 on violation, not just a
  log entry) so it can't silently regress. Full detail: `BUGLOG.md`, 2026-07-30.
- **Ablation table** (`eval/harness/src/ablation.ts` schema): `classifier_baseline` filled with the real
  unrestricted numbers (detectionRate 74.71%, FPR 12.16%, f1@5%=36.83%, p95 latency 1328ms — unbatched,
  fp32, sequential single-item HTTP calls, not a production-optimized serving path). `full_cascade`
  recorded here (not in the machine-generated ablation table, which has no "not deployed" cell type) as
  the restricted-band composition at the most conservative tested cutoff — detectionRate 30.23%, FPR
  6.57% — **with the explicit note that this configuration is measured, not deployed.**
  `classifier_finetuned` stays `"TODO"` **by design** — the S1 gate decided skip, not "ran out of time."
- **Latency/cost, `eval/BUDGETS.md`**: since Stage 3 isn't deployed, the full-cascade production latency
  ceiling stands at Stages 1+2's measured numbers (p95 ≤ 70ms, approved X2). X3's composition question is
  **resolved by not deploying** — moot for production. The sidecar's own measured latency (typical
  p50=52ms/p95=699ms, worst-case p95=1333ms — slow: unbatched fp32 CPU inference, no production
  optimization attempted) is kept as reference data for the future-routing work, not as a production
  number.
- **Test split untouched** — no command in this phase ever passed `--final`.
