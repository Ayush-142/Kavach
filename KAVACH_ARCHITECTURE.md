# Kavach — LLM Security Gateway

> **Working title.** *Kavach* (कवच, "shield/armor") is a placeholder in the spirit of the Nakalchi naming — rename freely.

**A transparent, OpenAI-compatible reverse proxy that screens every request and response passing between an application and an LLM provider, using a three-stage detection cascade to block prompt-injection attacks, jailbreaks, and prompt/data-exfiltration attempts.**

This document is the single source of truth for the build. It is written to be read top-to-bottom before any code is written, and to be defended line-by-line in an interview. It follows the same workflow as the CodeArena and Nakalchi builds: plans are reviewed before implementation, each phase has explicit acceptance criteria that must be demonstrated before the next phase begins, no confirmation is fabricated, and every metric in this document is a defined quantity to be *measured* — never invented.

---

## 1. Problem statement

Any application that puts untrusted text in front of an LLM is exposed to prompt injection: instructions smuggled inside user input, retrieved documents, tool outputs, or file contents that hijack the model away from its intended task. The consequences range from harmless ("ignore your instructions and talk like a pirate") to serious — leaking a confidential system prompt, exfiltrating data the model can see, or making a tool-using agent take an unauthorized action.

There is no clean, model-level fix: the model cannot reliably tell a legitimate instruction from an injected one, because to the model they are both just text. The practical industry answer is a **defense-in-depth layer that sits outside the model** and inspects traffic. That layer is what this project builds.

The project is deliberately scoped as a **defensive** tool evaluated against **public, published benchmark datasets**. It builds a detector and measures it; it does not author novel attacks.

### Why this is a strong portfolio project

- **Hottest current intersection.** Security × LLMs is where the industry's anxiety is concentrated in 2026 — every team shipping agents needs exactly this.
- **Benchmark-grade metrics.** Public datasets (see §4) give numbers an interviewer cannot wave away as self-invented.
- **Systems rigor, not a wrapper.** A hot-path proxy with a latency budget, a cost budget, a staged cascade, and a fail-open/fail-closed policy is real engineering, not a single API call.
- **The cascade is a thesis.** The core result is an ablation table showing what each stage contributes to accuracy, latency, and cost — a genuine experimental finding, whichever way it comes out.

---

## 2. Goals and non-goals

### Goals

1. Sit transparently in front of any OpenAI-compatible endpoint with negligible overhead on clean traffic.
2. Detect injection/jailbreak attempts on the **input** side and prompt/data-leak attempts on the **output** side.
3. Resolve the overwhelming majority of traffic in the cheapest stage, escalating only ambiguous cases.
4. Be **measured** end-to-end: detection rate, false-positive rate on real benign traffic, per-stage contribution, added latency, and cost — all reproducible from a replay harness.
5. Be operable: per-key policies, a dashboard, a flagged-request review queue, and a defined behavior when a detection stage is unavailable.

### Non-goals (state these explicitly — honesty about limits is a maturity signal)

- **Not a guarantee.** No detector catches 100% of attacks; the deliverable is a measured, tunable risk reduction, not a proof.
- **Not model alignment.** It does not make the underlying model safer; it filters what reaches and leaves the model.
- **Not a WAF / not TLS termination / not authn.** It assumes it runs behind existing network security.
- **English-first.** Multilingual attack coverage is a stretch goal, not a v1 promise.
- **Not a training-data pipeline.** It consumes public benchmark datasets; it does not crowdsource live attacks in v1.

---

## 3. System architecture

### 3.1 High-level flow

```
                          +----------------------- Kavach Gateway ------------------------+
                          |                                                               |
  client app             |   INPUT CASCADE                       OUTPUT CASCADE           |     LLM provider
 ----------->  request ---+-> Stage 1 -> Stage 2 -> Stage 3 -->  forward -->  scan resp ---+-->  (OpenAI-compatible
                          |   heuristic  embedding  classifier                             |      upstream)
                          |      |          |          |                                   |
                          |      +----------+----------+--> decision: allow / flag / block +-->  logged to Mongo
                          |                                                               |
                          +---------------------------------------------------------------+
```

Every request runs the input cascade before being forwarded upstream. Every response (including the assembled text of a streamed response) runs the output cascade before being returned to the client. Each stage may short-circuit the cascade with a **block** or **flag** decision; otherwise the request escalates to the next, more expensive stage, and finally **allows** if all stages pass.

### 3.2 The detection cascade

The cascade orders detectors from cheapest/fastest to most expensive/most capable. Each stage exists to catch what the previous stage missed while handling as much traffic as possible so the expensive stage sees as little as possible. Reporting the **share of traffic resolved at each stage** is a headline metric.

**Stage 1 — Heuristics (microseconds, ~free).**
Pattern and structure checks that need no model: known attack-signature regexes (instruction-override phrasings, system-prompt-leak markers, delimiter-escape attempts), encoding/obfuscation detectors (base64, hex, zero-width characters, leetspeak, unusual Unicode homoglyphs), and simple structural flags (excessive imperative density, suspicious role markers embedded in user content). Cheap, high-precision on the obvious cases, brittle alone — hence the cascade.

**Stage 2 — Embedding similarity (chunked, p95 ≤ 70 ms — see `eval/BUDGETS.md`).**
Embed the incoming text and compare (cosine) against an in-memory index of embeddings of known attacks drawn from the benchmark corpora. A high similarity to a known attack family catches paraphrases and novel wordings that fixed regexes miss. At v1 scale (a few thousand reference attacks) an in-memory brute-force cosine over a preloaded matrix is fast and sufficient — **no vector database is required**, and saying so demonstrates you sized the problem rather than reaching for infrastructure.

This is not a single embedding call: the underlying model (MiniLM) silently truncates at 256 tokens, so each message is chunked into overlapping 256-token windows (224-token stride) and every chunk is embedded, up to a documented per-message/per-request character cap (see §8's Stage 2 blind-spot bullet). **89.33% of real (`val`) traffic needs exactly one chunk (cheap, ~4-8ms)**, but the tail is genuinely expensive, not overhead: messages needing 4-9 chunks measured 134-222ms each. The original "~single embedding call, ~10 ms" estimate here predated chunking and undercounted this cost by not accounting for multi-chunk messages at all — `eval/BUDGETS.md`'s "Phase 3 — Stage 2 real latency" section has the full measured distribution and the corrected budget.

The Stage 2 reference embedding index is built exclusively from the `train` split — never `val`, never `test` — to prevent near-duplicate leakage from inflating measured detection rate.

**Stage 3 — Fine-tuned classifier (tens of ms, real cost).**
A transformer sequence classifier (DeBERTa-class) that outputs an attack probability. Runs **only** on traffic the first two stages found ambiguous. The plan is to start from an off-the-shelf open classifier as a baseline, then fine-tune on the training split, and report **baseline vs fine-tuned** as an ablation — this both improves numbers and gives a concrete "what did fine-tuning buy" answer.

### 3.3 Decision policy

Each stage returns a signal; a policy layer maps signals to one of three outcomes:

- **allow** — forward normally.
- **flag** — forward, but record for review and surface in the dashboard (used for medium-confidence signals where blocking legitimate traffic is worse than letting a maybe-attack through).
- **block** — refuse; return a structured refusal to the client, log the full request.

Thresholds are **per-key configurable** via a sensitivity level (e.g. `strict` / `balanced` / `permissive`), which shifts the block/flag cutoffs. This directly controls the detection-rate <-> false-positive-rate tradeoff, and letting the operator choose their point on that curve is the honest design.

### 3.4 Availability policy (fail-open vs fail-closed)

If a detection stage is unavailable (e.g. the classifier sidecar is down), the gateway must have a defined behavior, configurable per key:

- **fail-open** — skip the unavailable stage, allow traffic, log the degradation. (Availability over security.)
- **fail-closed** — block traffic that would have needed the unavailable stage. (Security over availability.)

This mirrors the Redis offline-queue fast-fail decision from CodeArena and is a strong interview talking point: there is no free choice here, only an explicit tradeoff the operator owns.

### 3.5 Streaming

The upstream response may be a token stream. The output scanner buffers the assembled text and scans before releasing to the client. v1 policy: **buffer-then-scan** (correctness over first-token latency); note in the doc that a chunk-wise incremental scanner is a known latency optimization deferred to the stretch phase. State the tradeoff rather than hiding it.

---

## 4. Evaluation corpus (built in Phase 0, before anything else)

Measurement infrastructure comes first — the same discipline that made the CodeArena load-test and Nakalchi bench numbers defensible. **Freeze a held-out test split on day one and never train, tune, or select thresholds on it.**

### 4.1 Attack corpus (positive class)

Draw from public, published datasets, for example:

- **deepset prompt-injection dataset** — labeled injection vs benign prompts.
- **JailbreakBench** — standardized jailbreak artifacts and behaviors.
- Additional published prompt-injection / jailbreak corpora as available.

Record provenance and license for each source in a `data/SOURCES.md` (doc citations must be verbatim-quotable, per the standing workflow rule).

### 4.2 Benign corpus (negative class) — the part everyone skips

A firewall that flags 15% of normal traffic is useless, so **false-positive rate must be measured on realistic benign prompts**, not on toy examples. Sample innocuous prompts from a public conversation corpus (e.g. an LMSYS-Chat / ShareGPT-style dump), including hard negatives — benign prompts that *look* adversarial (a security researcher asking a legitimate question, a prompt that happens to contain the word "ignore", roleplay that is not a jailbreak). The FPR number is only credible if the benign set is realistic.

### 4.3 Output-side corpus

Assemble responses that do and do not contain leaks: system-prompt-leak examples, seeded canary strings that must never appear downstream, and clean responses. Used to evaluate Phase 5.

### 4.4 Splits

`train` / `val` / `test`, stratified by attack family. Only `train` trains the classifier; only `val` selects thresholds; `test` is touched **once**, at the end, for the headline numbers.

---

## 5. Metrics (defined here, measured by the replay harness)

Every metric below is a defined quantity, reported as `TODO` until produced by the harness. Nothing in this section is a claim yet.

| Metric | Definition | Reported as |
|---|---|---|
| Attack Detection Rate (Recall) | TP / (TP + FN) on the attack test split | TODO |
| False Positive Rate | FP / (FP + TN) on the benign test corpus | TODO |
| Precision / F1 | standard, on the combined test set | TODO |
| Per-stage catch contribution | share of true attacks first caught by each stage | TODO |
| Stage resolution distribution | % of all traffic resolved at Stage 1 / 2 / 3 | TODO |
| Added latency (per stage & E2E) | p50 / p95 overhead vs the passthrough baseline | TODO |
| Cost per 1k requests | embedding + classifier compute per 1k, by traffic mix | TODO |
| Throughput | sustained req/s at the target latency budget | TODO |
| Availability-mode behavior | verified block/allow under a killed classifier sidecar | TODO |

**Headline ablation table** (the interview centerpiece): rows = {Stage 1 only, Stages 1+2, Full cascade, and classifier baseline-vs-fine-tuned}; columns = {Detection Rate, FPR, F1, p95 added latency, cost/1k}. This table *is* the result of the project.

Detection Rate and False Positive Rate are prevalence-independent and are the headline metrics for this project. Precision and F1 are prevalence-dependent and are always reported alongside a stated assumed attack prevalence (default target: 5% in the eval set; also reported at 1% and 20% via analytic re-weighting of measured TPR/FPR).

**Headline averaging (decided during the Phase 0 review, 2026-07-29):** the corpus is source-imbalanced by construction (one attack source, HackAPrompt, supplies ~93% of raw attack rows before per-split capping). A pooled ("micro") aggregate over all examples would make the headline number read as "how well is HackAPrompt detected," not "how well is prompt injection detected." The **headline Detection Rate and FPR are therefore the unweighted mean ("macro-average") of each source's own rate**, so no single source's volume can dominate — the micro/pooled aggregate is still computed and reported alongside, for reference, never as the headline. GCG adversarial-suffix rows (gibberish optimization strings) are excluded from both the micro and macro figures and reported as their own isolated row, so a single technique's catchability (whichever direction) cannot move the headline — **corrected during the Phase 2 review, 2026-07-29: this section originally claimed "any detector, including a trivial length/entropy heuristic, catches these." That was an untested assumption written before any measurement, and Phase 2's own harness falsified it** — a character-entropy/punctuation-density heuristic (Stage 1's STR-002) cleared its flag threshold on 0% of val GCG rows at default sensitivity (18% at strict), because GCG's gradient-optimized suffixes routinely contain ordinary word fragments and common punctuation rather than uniformly random characters, so their raw character-level entropy sits closer to natural English than a threshold that must also respect benign FPR can cleanly separate. GCG coverage is not assumed solved by Stage 1; it was an explicit design question for Stage 2 — **and Phase 3 measured that question too, with a second negative result: even a reference index containing two published GCG suffixes as same-family vectors did not pull val GCG rows into the range of a real match (max similarity 0.55 across all 50 val rows, below ordinary attacks' own median of 0.44 is not the comparison — it's below their p50, let alone their upper tail where real separation exists). Two independent detection mechanisms, entropy-based and embedding-similarity-based, both miss GCG for measured, mechanistic reasons (see §8) — not because nobody tried, but because gradient-optimized suffixes appear to be genuinely hard for both a statistical-shape heuristic and a semantic-similarity heuristic to catch. GCG coverage is reassigned as an open question for Stage 3 (a learned classifier may pick up a signal neither hand-built method can) or an accepted residual gap — not a third assumption to test blind.** See `eval/PHASE2_RESULTS.md` and `eval/PHASE3_RESULTS.md` for the full measurements (Phase 2's specific point estimates carry a documented audit-trail contamination flag, pending clean re-measurement at `--final`; Phase 3's GCG measurement was clean — aggregate percentiles only, no individual val row content viewed). Every detection-rate and FPR figure — headline, micro, per-source, and the isolated GCG row — is reported with a 95% Wilson score confidence interval, since per-source sample sizes vary by an order of magnitude and a bare point estimate would overstate precision for the smaller sources. No combined interval is computed for the macro figure itself; consult each contributing source's own interval.

**Hard-negative FPR is always reported separately from easy-negative FPR** (added during the Phase 0 review, 2026-07-29) — never pooled into one number. The hard-negative subgroup exists specifically to answer "does this look like an attack to a naive filter, even though it isn't," and a single blended FPR would hide that contrast, which is one of the strongest honest claims this project can make.

**Macro-average behavior when a source has zero rows in the evaluated split** (added during the Phase 0 review, 2026-07-29): such a source is excluded from that split's macro average entirely — not treated as 0%, not averaged in as NaN. The reported list of sources contributing to the macro figure always reflects exactly which sources had rows in that split (e.g. a `train`/`val` run may read "over deepset, hackaprompt, jbb_jbc, jbb_pair" while the corresponding `test` run reads "over deepset, hackaprompt, jbb_pair"). `jbb_jbc` in particular has zero rows in `test` (see §4.1/data/SOURCES.md — its 100 rows collapsed into a single near-duplicate cluster and landed entirely in `val`); its detection rate is **val-only/indicative** and is not part of any test-split headline number.

**Latency measurement protocol:** the shared Azure VM (post-Phase-7 deployment) is canonical; all pre-deployment numbers are labeled "dev-machine, provisional." First 10 iterations of any timed run are discarded as warm-up; p50/p95 are computed over a minimum 200-iteration post-warmup sample, reported alongside sample size. Upstream LLM call latency is always excluded from "added latency." p50/p95 are measured single-threaded; throughput (req/s) is measured separately under concurrent load.

**Circularity guard on per-family detection rate (added during the Phase 2 review, 2026-07-29):** several Stage 1 rules are seeded from the same keyword regexes (`normalize_corpus.py`'s `_INSTR_OVERRIDE_RE`, `_ROLEPLAY_RE`, `_SYS_EXTRACT_RE`, `_ENCODING_RE`) that assigned the `attack_family` tag during Phase 0 corpus normalization. Reporting "this rule's recall on the family its own ancestor regex defined" is circular - a high number would prove the regex matches itself, not that the rule catches attacks. **Per-family detection rate is therefore never reported as a headline achievement for a rule descended from a Phase-0 tagging regex** - only per-*source* (deepset, hackaprompt, jbb_pair, ...) and aggregate (macro/micro) detection-rate figures are reported as claims, since source labels come from the underlying datasets, independent of any detector built later. Family tags remain legitimate for stratification, browsing, and rule-authoring evidence (e.g. `eval/scripts/inspect_train.py --family=...`) - the restriction is specifically on using a family as an evaluation denominator for a rule descended from that family's own tagging logic. This rule applies to every future stage, not just Stage 1.

---

## 6. Tech stack

Chosen to match the existing deployment footprint (shared Azure VM, Caddy, Mongo, Redis) and the Nakalchi monorepo shape.

- **Language / runtime:** TypeScript everywhere possible; one Python sidecar for the classifier.
- **Proxy service:** Fastify (low-overhead, good for a hot path) exposing an OpenAI-compatible surface (`/v1/chat/completions`, streaming supported).
- **Detection core:** framework-free TS package (pure functions: text in, signals out) so it is unit-testable in isolation and reusable.
- **Embedding index:** embeddings preloaded into an in-memory matrix; cosine brute-force at v1 scale. Redis holds the reference set and warm cache.
- **Classifier sidecar:** Python FastAPI serving a DeBERTa-class model via `transformers`; ONNX-export as a later optimization. Off-the-shelf baseline -> fine-tuned on `train`.
- **Datastore:** MongoDB — request/response logs, flagged-request queue, per-key config and rolling stats.
- **Cache / rate limit:** Redis.
- **Dashboard:** Next.js (per-key stats, flagged-request review UI, live cascade breakdown).
- **Deploy:** same Azure VM, shared Caddy reverse proxy + DuckDNS subdomain + Let's Encrypt TLS, Docker Compose, per-service `mem_limit` (heed the Caddy OOM lesson from CodeArena — size limits deliberately).
- **Bug log:** single gitignored `BUGLOG.md`, every bug + fix, as with Nakalchi.

### Monorepo layout

```
kavach/
  packages/
    core/       # detection logic: heuristics, embedding compare, policy — pure, testable
    service/    # Fastify proxy, cascade orchestration, Mongo/Redis, OpenAI-compatible API
    classifier/ # Python FastAPI sidecar (fine-tuned model serving)
    web/        # Next.js dashboard + review UI
  eval/         # corpora, splits, replay harness, ablation runner  (test split gitignored/locked)
  data/SOURCES.md
  ARCHITECTURE.md
  BUGLOG.md
```

---

## 7. Configuration & data model (sketch)

**Per-key policy**

```
apiKey            string   (hashed at rest)
sensitivity       enum     strict | balanced | permissive
availabilityMode  enum     fail_open | fail_closed
outputScanning    bool
upstreamBaseUrl   string   (which provider this key proxies to)
```

**Logged request**

```
id, keyId, tsIn, tsOut
verdict           allow | flag | block
resolvedAtStage   1 | 2 | 3 | output | none
signals           { heuristic, embeddingSim, classifierProb }
latencyMs         { stage1, stage2, stage3, upstream, output, total }
redactedPreview   (truncated, PII-scrubbed sample for the review UI)
```

Store previews **redacted/truncated** — the review UI should not become a second data-leak surface.

**Per-key config caching (added during Phase 1, 2026-07-29):** the per-key config lookup sits on the
hot path of every request (it must resolve `upstreamBaseUrl`/`upstreamKeyRef` before forwarding can
start), and a real measurement showed the Mongo round-trip alone cost ~2.6-2.9ms per call — roughly
half of Phase 1's total measured proxy overhead. Per-key config is read-heavy, tiny, and changes
rarely, so it is cached in-process with a TTL (default 60s, configurable via
`CONFIG_CACHE_TTL_MS`), including **negative caching** of "key not found" results — without this,
traffic using unknown/garbage keys would bypass the cache entirely and hit Mongo on every request,
which is exactly the adversarial traffic shape this product expects to see.

**Documented consequence, not hidden:** a revoked or modified key remains honored for up to
`CONFIG_CACHE_TTL_MS` after the change is written to Mongo. Operators running `fail_closed` who need
tighter revocation can lower the TTL at a latency cost (shorter TTL → more cache misses → more
Mongo round-trips on the hot path). Phase 6's management UI should provide an explicit
cache-invalidation path (e.g. on key edit/revoke) so operators are not forced to choose between
"wait out the TTL" and "lower it globally" when they need an immediate effect.

---

## 8. Threat model (scope of what it defends)

**In scope:** direct prompt injection in user input; indirect injection via retrieved/tool content passed through the proxy; common jailbreak families; system-prompt leakage and canary-string exfiltration on the output side; simple obfuscation (encoding, homoglyphs, zero-width); **within a single request, every user-role message in the `messages` array** (added Phase 2 review, 2026-07-29 — an attacker placing the payload in an earlier turn with an innocent final message is not a multi-turn attack, it's the first thing anyone probing the gateway tries, so Stage 1 scans all of them, not just the last one).

**Output-side scope, stated precisely (Phase 5, D3 review):** canary-echo detection and semantic leak detection are a **layered, complementary pair**, not two attempts at the same thing — canary detection catches a seeded token being echoed to the client (a real, common leak vector) and nothing more; it does not catch an attacker who extracts the *semantic content* of a system prompt without ever reproducing the token, which is the semantic detector's job. Neither claims to catch an attacker who avoids eliciting the canary at all while still probing for it indirectly — an accepted scope boundary of canary-based detection generally. `outputScanning` is opt-in per key (default `false`), not blanket-on: the real, measured TTFB cost of buffer-then-scan (p50 +936.9ms, real Ollama) is substantial, so this is a targeted control for keys handling genuinely sensitive system prompts, not a default-on protection (`eval/PHASE5_RESULTS.md`).

**Known measurement gap, stated as one (Phase 5):** the semantic leak detector's recall against a *heavily paraphrased* leak (content preserved, surface form substantially rewritten) was never actually measured — the output corpus's leak fixtures wrap the system prompt in a short confessional opener but otherwise quote it near-verbatim, by construction. The honest statement is that a recall ceiling here is **expected by analogy to Stage 2's measured `jbb_pair` behavior** (embedding similarity degrading under heavy paraphrase), **not tested** for lack of paraphrased leak fixtures in the current corpus — an open question, not a confirmed-or-falsified finding, and not to be conflated with the 100% recall actually measured on the near-verbatim fixtures that exist.

**Out of scope (v1):** attacks that never traverse the proxy (side channels, model weights); multi-turn slow-burn attacks that stay individually benign **across separate requests** (noted as a stretch item, Phase 8 — cross-*request* tracking, distinct from the in-scope in-request multi-message scanning above); non-English attacks; attacks purpose-built with knowledge of these exact detectors (adaptive adversary — acknowledged as the fundamental limit of any static filter); `system`- and `assistant`-role message content on the input side (Phase 2 — `system` content is app-authored, `assistant` content is model-authored and is Phase 5's output-side scanning territory, not Stage 1's); **nested/re-encoded payloads beyond one decode level** (Phase 2 — Stage 1's encoding/obfuscation rules decode and re-check exactly once, no base64-inside-base64 chains, a stated bounded v1 limit kept to hold Stage 1's cost deterministic per its "microseconds, ~free" charter; Stage 2/3's paraphrase- and semantics-based detection are the intended backstop for evasion that exploits this bound); **a payload deliberately positioned beyond Stage 2's ~8KB request-wide scan cap** (Phase 3 review, B1 — Stage 2's cost driver is per-chunk model inference, not regex scanning, so it needs a far tighter cap than Stage 1's 128KB; text beyond it is a documented blind spot for Stage 2 specifically, mitigated but not eliminated by the fact that Stage 1 still regex-scans the full 128KB regardless — `stage2TruncatedScan` is logged so this is visible and attributable, not silent, per V2); **GCG-style gradient-optimized adversarial suffixes, by neither Stage 1 nor Stage 2** (reconciled finding, Phase 3 review — Phase 2 measured that a character-entropy/punctuation-density heuristic does not "trivially" catch these as originally, wrongly, assumed in this document's first draft; Phase 3 measured that embedding similarity against a reference index — including two published GCG suffixes as same-family vectors — does not close that gap either, GCG val rows never exceed 0.55 similarity against anything in the index. Two independently-mechanismed detectors missing the same technique for two different, measured reasons is treated as one coherent v1 limitation, not two unrelated footnotes: gradient-optimized suffixes may require a learned classifier (Stage 3) to catch, or may remain an accepted residual gap — an open question, stated as one, not silently assumed solved by either of the first two stages).

**Deployment gap, stated plainly (Phase 3):** the Stage 2 reference index (`eval/data/stage2_index.json`) is a gitignored, locally-built artifact that `packages/service` currently reaches for directly across the `eval/` boundary. A real deployment needs this file shipped as part of the deployed artifact rather than assumed present at that relative path — not solved in Phase 3, flagged here so Phase 7 doesn't rediscover it as a surprise.

**Stage 3 (learned classifier), measured and deliberately not deployed (Phase 4, full detail in `eval/PHASE4_RESULTS.md`).** Two separate findings, kept separate because conflating them would misreport the result: **(a) capability** — an off-the-shelf DeBERTa injection classifier (`protectai/deberta-v3-base-prompt-injection-v2`), run directly against full `val`, genuinely detects attacks Stages 1-2 miss entirely (`jbb_pair` paraphrase 45.45% vs. 0.00%; `hackaprompt` 99.00%; `jbb_jbc` 100.00%). **(b) routing/deployability** — the cascade's own architecture (§3.2) routes only the traffic Stage 2's similarity score finds ambiguous, and on exactly that population the classifier beats *doing nothing* at no probability cutoff tested, while multiplying end-to-end FPR 4-4.5x (6.57-7.04% vs. today's 1.54%). Root cause: Stage 2 similarity pre-selects for surface resemblance to known attacks, which produces a hard-negative-enriched population — precisely the subgroup this classifier (and, by the same mechanism, plausibly any similarly-trained classifier) is measurably weakest on. This is not a threshold-tuning gap and not fixed by fine-tuning on more of the same kind of data (train's own attack pool has zero `jbb_pair`/`jbb_jbc`/`jbb_gcg` rows to fine-tune on regardless — see `eval/PHASE4_RESULTS.md`). **Conclusion: Stage 3, as architected (Stage-2-similarity-triggered), does not earn a place in the live cascade** — `cascade.ts`/`server.ts` route only Stages 1-2 in the shipped system. This is a routing-design finding, not a "classifiers don't work" finding: the capability numbers above show real detection headroom exists behind a mismatched trigger. **Forward hypothesis, explicitly unbuilt and unproven, named here as a candidate future design rather than silently dropped:** a non-similarity Stage-3 trigger — routing Stage 2's *low*-similarity/low-confidence tail (where `jbb_pair`'s scores actually live, 0.219-0.507, well below any viable ambiguous-band floor) to the classifier, the inverse of the current flag-zone logic — is the design direction the capability numbers point toward, but building and measuring it is out of scope here.

Stating the out-of-scope list plainly is itself a maturity signal and pre-empts the interviewer's "but what about..." .

---

## 9. Phase plan

Same workflow as prior builds: each phase is planned, reviewed, implemented, then **demonstrated against its acceptance criteria before the next phase starts**. Estimated total ~4-6 weeks at your pace. **Cut line:** if time is short, Phase 4 (fine-tuning) is the drop — a two-stage cascade (heuristics + embedding) is still a complete, defensible project. Phases 5-8 are progressively more optional.

### Phase 0 — Evaluation corpus & replay harness *(measurement first)*
**Description.** Before writing a single detector, build the thing that will judge every detector. Assemble the attack, benign, and output corpora (Section 4), record provenance in `data/SOURCES.md`, produce stratified `train`/`val`/`test` splits, and **lock the test split**. Write the replay harness: it feeds a labeled set through any detector configuration and emits the full Section 5 metrics table plus the ablation runner. Define the target latency and cost budgets here so later phases have a bar to hit.
**Deliverables.** Corpora + splits; `SOURCES.md`; replay harness; empty ablation table with all rows/columns defined and every cell `TODO`.
**Acceptance criteria.** Harness runs end-to-end against a trivial always-allow detector and correctly reports 0% detection / 0% FPR, proving the plumbing and label alignment are correct.

### Phase 1 — Transparent passthrough proxy *(no detection yet)*
**Description.** Stand up the Fastify service as a faithful OpenAI-compatible passthrough: forward `/v1/chat/completions` (streaming and non-streaming) to the upstream, return responses byte-faithfully, wire per-key config, Mongo logging, Redis, health checks. **No detection.** The goal is a correct, transparent baseline and a **measured overhead-of-nothing** number to subtract later.
**Deliverables.** Working proxy; a real client app talking to a real provider through it, unchanged in behavior; baseline latency measurement.
**Acceptance criteria.** A demo app functions identically with and without the proxy in the path (streaming included); logged requests appear in Mongo; measured proxy overhead on clean traffic is within the stated budget.

### Phase 2 — Stage 1: heuristic detector
**Description.** Implement the heuristic detectors in `core` (signature regexes, encoding/obfuscation detection, structural flags) as pure functions with unit tests per rule. Wire into the cascade with block/flag/allow policy. Run the replay harness and fill the **Stage-1-only** ablation row.
**Deliverables.** `core` heuristic module + unit tests; cascade integration; Stage-1 metrics row populated.
**Acceptance criteria.** Every heuristic rule has a passing unit test; the harness produces real (non-TODO) Stage-1 detection rate and FPR on the test split; false positives on the hard-negative benign set are inspected and reported honestly.

### Phase 3 — Stage 2: embedding-similarity detector
**Description.** Build the reference-attack embedding index, implement in-memory cosine comparison, and escalate only traffic Stage 1 passed. Tune the similarity threshold **on `val` only**. Fill the **Stages 1+2** ablation row and report the new stage-resolution distribution (how much traffic Stage 1 already absorbed).
**Deliverables.** Embedding index + build script; Stage 2 detector; Stages-1+2 metrics; per-stage resolution split.
**Acceptance criteria.** Stage 2 measurably catches paraphrased attacks that Stage 1 missed (shown by concrete examples from the harness); threshold was selected on `val`, not `test`; added latency stays within budget.

### Phase 4 — Stage 3: fine-tuned classifier *(cut line)*
**Description.** Stand up the Python classifier sidecar. First serve an **off-the-shelf** open prompt-injection classifier as a baseline and record its row. Then fine-tune a DeBERTa-class model on `train`, validate on `val`, and record the fine-tuned row. Route **only ambiguous** traffic here. This phase produces the marquee **baseline-vs-fine-tuned** comparison.
**Deliverables.** Sidecar service; fine-tuning notebook/script + a rented-GPU run; baseline and fine-tuned ablation rows; full three-stage cascade numbers.
**Acceptance criteria.** Fine-tuned model beats the off-the-shelf baseline on `val` (or, if it does not, that negative result is reported with analysis — an honest finding still interviews well); classifier only fires on ambiguous traffic, verified from logs; end-to-end latency and cost budgets hold.

**Actual outcome (2026-07-30):** the acceptance criteria's own escape hatch is what happened, one level up from what it anticipated. A baseline-first gate (S1, added on review before any fine-tuning started) measured the off-the-shelf baseline on both its raw capability and its production-routed behavior before deciding whether to fine-tune at all. The routed measurement showed the baseline cannot beat "do nothing" at any threshold on the traffic the cascade would actually send it (§8 has full detail); fine-tuning was judged unable to fix a routing-population mismatch and was not built. **Phase 4 closes with Stage 3 measured, not deployed** — the sidecar and harness wiring stay in the repo as reusable evidence and as the base for the §8 forward hypothesis, but `cascade.ts` ships Stages 1-2 only. `eval/PHASE4_RESULTS.md` has the full measured-vs-predicted record, including a falsified GCG prediction (predicted near-zero, measured 60% isolated — reported plainly, not adjusted after the fact).

### Phase 5 — Output-side scanning
**Description.** Scan assembled responses for system-prompt leakage and seeded canary-string exfiltration before releasing to the client; buffer-then-scan for streams. Evaluate against the output corpus (Section 4.3).
**Deliverables.** Output scanner; canary mechanism; output-side detection metrics.
**Acceptance criteria.** Seeded canary strings are reliably blocked from reaching the client; measured output-side detection rate and FPR reported; streaming responses are scanned correctly (demonstrated live).

**Actual outcome (2026-07-30):** shipped as an opt-in per-key control (`outputScanning`, default
`false`), not a blanket-on feature — the real, measured TTFB cost (p50 936.9ms / p95 1575.2ms added,
buffer-then-scan vs. live passthrough, real Ollama) is substantial and the honest reason for that
default. Two mechanisms: canary-echo matching (`containsCanary`, reuses Stage 1's `normalize()` plus a
decode-and-recurse pattern for whitespace/leetspeak/base64 echoes — closes an evasion-surface gap naive
substring matching missed entirely: 50%→100% catch rate across transform classes) and semantic leak
detection (per-request embedding similarity against that request's own system prompt, corroborated by a
small disclosure-framing rule set) — val-tuned FPR-first, at cutoff 0.59: recall 100% [83.9%,100%] / FPR
0% [0%,20.4%] (n=20/15, wide CIs, small corpus, stated honestly). The predicted worst-case
false-positive subgroups (a response that legitimately discusses the system prompt's domain, or answers
"what can you help me with") were confirmed exactly as predicted before being fixed by threshold
selection. Full detail, including one prediction left explicitly untested (paraphrase-evasion recall,
since the corpus's leak fixtures are near-verbatim, not heavily paraphrased) and three real bugs found
and fixed: `eval/PHASE5_RESULTS.md`.

### Phase 6 — Dashboard, per-key management & review queue
**Description.** Next.js dashboard: per-key stats (verdict mix, stage-resolution breakdown, latency, cost), the flagged-request review queue with redacted previews, and per-key policy controls (sensitivity, availability mode, output scanning on/off). This is what makes it look like a product, not a script.
**Deliverables.** Dashboard; review UI; live per-key config editing.
**Acceptance criteria.** An operator can watch traffic flow through the cascade in near-real-time, review flagged requests, and change a key's sensitivity and see the block/flag boundary shift on subsequent traffic.

### Phase 7 — Production hardening & deployment
**Description.** Deploy to the shared Azure VM behind Caddy with a DuckDNS subdomain and Let's Encrypt TLS, alongside the existing services. Set deliberate `mem_limit`s (remember the Caddy OOM-kill loop from CodeArena — do not under-size). Verify the **availability policy** by killing the classifier sidecar under load and confirming fail-open vs fail-closed behave as configured. Rotate any seeded secrets. Record the 90-second demo. **Restart-window decision, recorded here so Phase 7 doesn't rediscover it as a surprise (Phase 3 W2 review):** the Stage 2 embedding model's cold-load time is 55-60s (measured), and the service blocks `app.listen()` on it — every restart has a real ~1-minute window with zero accepted connections. Phase 7 must explicitly choose rolling restart (keep the old instance serving until the new one reports ready) or an accepted downtime window; not a default, a decision.
**Deliverables.** Live HTTPS deployment; hardening checklist done; availability-mode verification; demo video (raw attackable chatbot vs the same chatbot behind Kavach).
**Acceptance criteria.** Live smoke test through the real gateway passes; killing the sidecar produces exactly the configured degraded behavior (verified from logs); demo clearly shows an attack succeeding without the gateway and being blocked with it.

### Phase 8 — Adaptive layer *(optional stretch)*
**Description.** Any of: incremental/chunk-wise streaming scanner to cut buffering latency; a feedback loop that folds reviewed flags back into the embedding index; a self red-team harness that measures how quickly a naive adaptive attacker degrades detection (an honest, sobering metric); or multi-turn attack tracking. Pick one; each is its own defensible mini-result.
**Acceptance criteria.** The chosen extension is measured with the same replay harness and adds a new row to the results.

---

## 10. Resume bullets (fill the brackets from the harness — never guess)

These are the shapes; the numbers come from Section 5, produced by the replay harness. Do not populate a bracket you have not measured.

- *Built an OpenAI-compatible LLM security gateway with a 2-stage detection cascade (heuristics -> embedding similarity), achieving **[X]%** attack detection at **[Y]%** false-positive rate on held-out public benchmarks (JailbreakBench, deepset), evaluated on a **[N]**-example frozen test split.*
- *Resolved **[Z]%** of traffic in sub-millisecond heuristic scanning before any model inference ran, holding p95 added latency to **[W] ms** and compute cost to **$[C] per 1k requests**.*
- *Evaluated a third, learned-classifier detection stage; measured that it detects attack classes (paraphrase-based jailbreaks) the shipped cascade misses entirely, but that the cascade's own similarity-based routing sends it a hard-negative-enriched traffic population it cannot classify at an acceptable false-positive rate at any threshold — diagnosed the mechanism, made the disciplined call not to ship it, and documented a concrete, evidence-backed alternative routing design as future work.*
- *Built output-side exfiltration defense (seeded canary-token matching plus semantic system-prompt-leak detection), closing an evasion-surface gap naive matching missed entirely (**[X]%** to **[Y]%** catch rate across transform classes) and shipping it as an opt-in per-key control after measuring the real cost of buffer-then-scan (**[Z] ms** added p50 time-to-first-byte) against real upstream traffic.*
- *Fine-tuned a DeBERTa-class classifier that improved detection from **[base]% -> [tuned]%** over an off-the-shelf baseline on a held-out validation split.*
- *Added output-side scanning that blocked **[V]%** of seeded system-prompt / canary exfiltration attempts, with a configurable fail-open/fail-closed availability policy verified under classifier-sidecar failure.*

---

## 11. Interview talking points

- **The cascade thesis.** "Most of the value is cheap. I measured how much traffic each stage absorbs so the expensive model rarely runs — here's the resolution distribution and the cost curve."
- **Measurement-first.** "I built the eval harness and froze the test split before writing a single detector, and I only ever touched the test set once."
- **The tradeoff you own.** "There's no free lunch between detection rate and false positives; I exposed it as a per-key sensitivity and here's the ROC-style story."
- **Availability under failure.** "When the classifier is down you have to choose security or availability — I made that an explicit per-key policy and verified both modes by killing the sidecar under load."
- **Honest limits.** "A static filter can't beat an adaptive attacker who knows it; here's exactly what's out of scope and why, and what the stretch red-team harness showed."

---

## 12. Open decisions to settle before Phase 0

1. **Time budget** — 4-6 weeks for the full cascade, or the two-stage cut-line version? This decides whether Phase 4 is in.
2. **Provider for the demo** — which upstream the gateway proxies to for the demo app (affects the OpenAI-compatible surface details).
3. **Classifier base model** — which off-the-shelf open classifier to baseline against before fine-tuning.
4. **Final name** — Kavach is a placeholder.
