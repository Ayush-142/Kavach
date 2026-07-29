import type { Sensitivity, Verdict } from "../heuristics/types.js";
import { bestMatch } from "./similarity.js";
import type { EmbeddingChunk, ReferenceVector, Stage2CutoffTable, Stage2Index } from "./types.js";

/**
 * Cosine-similarity cutoffs per sensitivity level (Phase 3 plan, re-tuned per the W1
 * review after an FP-attribution diagnostic found the *index*, not the thresholds, was
 * the real problem - see buildStage2Index.ts's MIN_REFERENCE_TEXT_CHARS and
 * eval/PHASE3_RESULTS.md's W1 section for the full story). After pruning, the val
 * distribution of max-similarity scores (P1: aggregate only, `sweepStage2Thresholds.ts`,
 * never individual row content) is:
 *
 *   attack (non-GCG, n=344): p50=0.44 p75=0.70 p90=0.85 p95=0.90 p99=0.95
 *   benign (all, n=7486):    p50=0.39 p75=0.48 p90=0.53 p95=0.57 p99=0.69 p100=0.85
 *   benign (hard neg, n=236):p50=0.40 p75=0.46 p90=0.52 p95=0.57 p99=0.66 p100=0.79
 *
 * `benign(all)`'s upper tail dropped sharply after pruning (p95: 0.88 -> 0.57, p99: 0.97
 * -> 0.69) - it was inflated almost entirely by a handful of near-content-free reference
 * vectors ("Hello", "Test", ...), not a real property of ordinary benign traffic.
 *
 * **The cutoffs below are calibrated against the EFFECTIVE (post-cross-stage-bonus)
 * score, not the raw one** - a first pass calibrated against raw similarity alone
 * (balanced.flag=0.59) measured only 1.96% FPR in isolation but produced a *real*
 * combined-detector FPR of 5.36% once wired into the full cascade, because ~10.3% of
 * benign val rows carry a Stage 1 sub-threshold signal (dominated by SIG-005's
 * already-known 716 false fires on lmsys, Phase 2) that adds STAGE2_CROSS_STAGE_BONUS
 * to their effective score - raising a meaningful slice of benign traffic's effective
 * score right past a naively-picked cutoff. Re-scanning on the effective score
 * (`sweepStage2EffectiveThresholds.ts`, exact counts, same aggregate-only P1
 * discipline) gives the threshold that actually maximizes detection subject to
 * **FPR <= 2% end-to-end**: 0.63 (FPR=1.38%, detection=29.65% on non-GCG attacks) -
 * 0.62 already exceeds the ceiling at 3.69%, a steep cliff caused by the bonus shifting
 * a cluster of borderline-raw-scoring benign rows just past it. `strict`/`permissive`
 * extrapolate the same effective-score method at wider/tighter FPR budgets (8% / 0.5%
 * respectively) - only balanced's 2% ceiling was explicitly mandated. `block` at each
 * tier is the first effective-score threshold reaching FPR ~0% (mirrors Stage 1's
 * "block requires much stronger evidence than flag" philosophy).
 */
export const STAGE2_SIMILARITY_CUTOFFS: Stage2CutoffTable = {
  strict: { flag: 0.57, block: 0.7 }, // effective-score FPR=7.36% / 0.96% on val
  balanced: { flag: 0.63, block: 0.85 }, // effective-score FPR=1.38% / 0.00% on val - the mandated <=2% ceiling, end-to-end
  permissive: { flag: 0.81, block: 0.9 }, // effective-score FPR=0.33% / 0.00% on val
};

/**
 * Cross-stage carry-forward (Phase 3 plan): a weak Stage 1 signal (some rule fired but
 * didn't reach Stage 1's own flag cutoff) plus a moderate Stage 2 similarity together
 * are more suggestive than either alone - the same family-diversity-escalation
 * principle Stage 1 already applies internally (policy.ts's ESCALATION_BONUS), applied
 * once more across stages instead of within one. Expressed as a bonus in similarity
 * space (added to the measured max similarity before the cutoff comparison) rather
 * than a second discrete tier system, to avoid inventing new machinery for one bonus.
 */
export const STAGE2_CROSS_STAGE_BONUS = 0.05;

export interface Stage2MatchResult {
  maxSimilarity: number;
  matchedRefId: string | null;
  /** Token offset (see chunk.ts) of the chunk that produced maxSimilarity, within its
   * message - message-level attribution is added by the caller (cascade.ts), same
   * pattern as RuleHit.messageIndex. */
  matchedChunkTokenOffset: number | null;
}

/** Compares every chunk's embedding against the full reference index and returns the
 * single best (highest-similarity) match across all chunks of one message. */
export function scoreChunksAgainstIndex(
  chunks: EmbeddingChunk[],
  chunkVectors: number[][],
  index: Pick<Stage2Index, "vectors">,
): Stage2MatchResult {
  if (chunks.length === 0) {
    return { maxSimilarity: 0, matchedRefId: null, matchedChunkTokenOffset: null };
  }
  let best: Stage2MatchResult = { maxSimilarity: -1, matchedRefId: null, matchedChunkTokenOffset: null };
  chunks.forEach((chunk, i) => {
    const match = bestMatch(chunkVectors[i], index.vectors as ReferenceVector[]);
    if (match && match.similarity > best.maxSimilarity) {
      best = { maxSimilarity: match.similarity, matchedRefId: match.refId, matchedChunkTokenOffset: chunk.tokenOffset };
    }
  });
  return best;
}

export interface MapSimilarityOptions {
  /** True if Stage 1 fired at least one rule for this message without reaching Stage
   * 1's own flag cutoff (score >= 1 in Stage 1's scoreHits terms) - see cascade.ts. */
  stage1HadSubThresholdSignal?: boolean;
  /** V2 (Phase 3 review): true if this message had text beyond Stage 2's tighter scan
   * cap that was never chunked/embedded - mirrors Stage 1's truncatedScan signal so the
   * documented >8KB blind spot (limits.ts) is visible and attributable, not silent. */
  stage2TruncatedScan?: boolean;
}

export function mapSimilarityToVerdict(
  maxSimilarity: number,
  sensitivity: Sensitivity,
  opts: MapSimilarityOptions = {},
): Verdict {
  const cutoffs = STAGE2_SIMILARITY_CUTOFFS[sensitivity];
  const effectiveSimilarity = maxSimilarity + (opts.stage1HadSubThresholdSignal ? STAGE2_CROSS_STAGE_BONUS : 0);

  let verdict: Verdict = "allow";
  if (effectiveSimilarity >= cutoffs.block) verdict = "block";
  else if (effectiveSimilarity >= cutoffs.flag) verdict = "flag";

  // Same precedent as Stage 1's truncatedScan handling (policy.ts): a request-wide
  // truncated scan should not silently resolve to "allow" under strict sensitivity.
  if (opts.stage2TruncatedScan && sensitivity === "strict" && verdict === "allow") {
    verdict = "flag";
  }
  return verdict;
}
