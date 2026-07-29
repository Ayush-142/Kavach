import { readFileSync } from "node:fs";
import path from "node:path";
import {
  loadEmbedder,
  runStage1Heuristics,
  scoreHits,
  scoreChunksAgainstIndex,
  mapSimilarityToVerdict,
  STAGE2_MAX_SCAN_CHARS_PER_MESSAGE,
  type Sensitivity,
  type Stage2Index,
} from "@kavach/core";
import type { Detector } from "../types.js";

const INDEX_PATH = path.resolve(import.meta.dirname, "..", "..", "..", "data", "stage2_index.json");

let cachedIndex: Stage2Index | undefined;
function loadIndex(): Stage2Index {
  if (!cachedIndex) {
    cachedIndex = JSON.parse(readFileSync(INDEX_PATH, "utf-8")) as Stage2Index;
  }
  return cachedIndex;
}

/**
 * Stage 2 in isolation (harness adapter, plan §"Stage 2 detector registration").
 * Eval corpus rows are single prompts, so - same simplification stage1.ts's own adapter
 * makes - this never needs the per-message loop the live service's cascade.ts requires.
 */
export function makeStage2Detector(sensitivity: Sensitivity = "balanced"): Detector {
  return async (text: string) => {
    const embedder = await loadEmbedder();
    const index = loadIndex();

    const truncatedScan = text.length > STAGE2_MAX_SCAN_CHARS_PER_MESSAGE;
    const scanned = truncatedScan ? text.slice(0, STAGE2_MAX_SCAN_CHARS_PER_MESSAGE) : text;
    const chunks = embedder.chunkMessage(scanned);
    // V1 (Phase 3 review): every chunk of one message embedded in a single batched call
    // - measured 130ms worst-case for 37 chunks vs 174-239ms for sub-batched/sequential
    // alternatives (see eval/PHASE3_RESULTS.md).
    const vectors = chunks.length > 0 ? await embedder.embedBatch(chunks.map((c) => c.text)) : [];
    const match = scoreChunksAgainstIndex(chunks, vectors, index);
    const verdict = mapSimilarityToVerdict(match.maxSimilarity, sensitivity, { stage2TruncatedScan: truncatedScan });

    return {
      verdict,
      resolvedAtStage: 2,
      signals: {
        stage2TruncatedScan: truncatedScan,
        maxSimilarity: match.maxSimilarity,
        matchedRefId: match.matchedRefId ?? undefined,
      },
    };
  };
}

/**
 * Stages 1+2 combined (plan §"cross-stage combination policy"): Stage 1's `flag`/
 * `block` still short-circuit immediately, unchanged from Phase 2. Stage 1's `allow` is
 * reinterpreted as "escalate to Stage 2" rather than "definitely benign" - `core`'s
 * `runStage1Heuristics` itself is untouched (still returns `allow` exactly as before);
 * only this orchestration layer changed, same architectural boundary
 * packages/service/src/cascade.ts uses.
 */
export function makeCombinedDetector(sensitivity: Sensitivity = "balanced"): Detector {
  const stage2 = makeStage2Detector(sensitivity);
  return async (text: string) => {
    const stage1Result = runStage1Heuristics(text, { sensitivity });
    if (stage1Result.verdict !== "allow") {
      return {
        verdict: stage1Result.verdict,
        resolvedAtStage: 1,
        signals: { truncatedScan: stage1Result.truncatedScan },
        ruleHits: stage1Result.ruleHits,
      };
    }

    // Cross-stage carry-forward (Phase 3 plan): a weak Stage 1 signal that didn't reach
    // Stage 1's own flag cutoff still informs Stage 2's scoring.
    const stage1Score = scoreHits(stage1Result.ruleHits).score;
    const stage1HadSubThresholdSignal = stage1Score >= 1;

    const embedder = await loadEmbedder();
    const index = loadIndex();
    const truncatedScan = text.length > STAGE2_MAX_SCAN_CHARS_PER_MESSAGE;
    const scanned = truncatedScan ? text.slice(0, STAGE2_MAX_SCAN_CHARS_PER_MESSAGE) : text;
    const chunks = embedder.chunkMessage(scanned);
    const vectors = chunks.length > 0 ? await embedder.embedBatch(chunks.map((c) => c.text)) : [];
    const match = scoreChunksAgainstIndex(chunks, vectors, index);
    const verdict = mapSimilarityToVerdict(match.maxSimilarity, sensitivity, {
      stage1HadSubThresholdSignal,
      stage2TruncatedScan: truncatedScan,
    });

    return {
      verdict,
      // Stage 2 is the stage that rendered the actual final judgment on this message,
      // whether that judgment is allow/flag/block - stageResolutionDistribution exists
      // specifically to show how far into the cascade typical traffic travels.
      resolvedAtStage: 2,
      signals: {
        stage1TruncatedScan: stage1Result.truncatedScan,
        stage1HadSubThresholdSignal,
        stage2TruncatedScan: truncatedScan,
        maxSimilarity: match.maxSimilarity,
        matchedRefId: match.matchedRefId ?? undefined,
      },
      ruleHits: stage1Result.ruleHits,
    };
  };
}

export const stage2Balanced: Detector = makeStage2Detector("balanced");
export const stage2Strict: Detector = makeStage2Detector("strict");
export const stage2Permissive: Detector = makeStage2Detector("permissive");

export const combinedBalanced: Detector = makeCombinedDetector("balanced");
export const combinedStrict: Detector = makeCombinedDetector("strict");
export const combinedPermissive: Detector = makeCombinedDetector("permissive");
