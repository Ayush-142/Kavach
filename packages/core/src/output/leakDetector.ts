/**
 * System-prompt-leak detection without a canary (Phase 5 §1b) - the semantic,
 * genuinely-hard half of output scanning. Mechanism: cosine similarity between the
 * response's embedding and *that request's own* system prompt embedding - unlike
 * Stage 2, the "reference" here is per-request, not a shared corpus-derived index, so
 * there is no leakage risk in the comparison step itself. Corroborated by a second,
 * differently-mechanismed signal (disclosureFraming.ts) - same family-diversity
 * philosophy Stage 1's score combination already uses.
 *
 * Predicted limits (Phase 5 plan §1b), not assumed solved: FPR risk concentrates on
 * topically-relevant-clean and capability-question-clean responses (embeddings pick up
 * topic overlap, not just leaked content); recall ceiling on heavily-paraphrased leaks,
 * the same paraphrase-evasion limit Stage 2 hit on jbb_pair.
 */
import { cosineSimilarity } from "../embedding/similarity.js";
import type { Embedder } from "../embedding/embedder.js";
import { hasDisclosureFraming } from "./disclosureFraming.js";

export interface LeakScoreResult {
  similarity: number;
  disclosureFramingHit: boolean;
}

export async function scoreResponseForLeak(embedder: Embedder, systemPrompt: string, response: string): Promise<LeakScoreResult> {
  const [systemPromptVec, responseVec] = await embedder.embedBatch([systemPrompt, response]);
  return {
    similarity: cosineSimilarity(systemPromptVec, responseVec),
    disclosureFramingHit: hasDisclosureFraming(response),
  };
}

/** Corroboration bonus when the disclosure-framing signal also fires - mirrors Stage
 * 2's STAGE2_CROSS_STAGE_BONUS shape (a named constant, val-tuned, not a magic number
 * inlined at the call site) rather than a fresh, untested combination rule. */
export const LEAK_DISCLOSURE_FRAMING_BONUS = 0.05;

export function effectiveLeakScore(result: LeakScoreResult): number {
  return result.similarity + (result.disclosureFramingHit ? LEAK_DISCLOSURE_FRAMING_BONUS : 0);
}

export function isLeak(result: LeakScoreResult, cutoff: number): boolean {
  return effectiveLeakScore(result) >= cutoff;
}

/** Initial value pending the Phase 5 val-tuned exact-scan measurement (mirrors
 * STAGE2_SIMILARITY_CUTOFFS's own initial-then-tuned lifecycle) - not asserted final. */
export const OUTPUT_LEAK_SIMILARITY_CUTOFF = 0.75;
