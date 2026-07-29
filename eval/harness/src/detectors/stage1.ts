import { runStage1Heuristics, type Sensitivity } from "@kavach/core";
import type { Detector } from "../types.js";

/**
 * Adapts `@kavach/core`'s `runStage1Heuristics` to the harness `Detector` contract
 * (plan P4/P5). Eval corpus rows are single prompts (`Example.text`), so this never
 * needs the per-message loop C1 requires in the live service - see
 * packages/service/src/cascade.ts for that.
 *
 * `sensitivity` is fixed per detector instance (not per-example) so a single harness
 * run measures one point on the sensitivity curve; plan P4 runs the headline
 * `stage1_only` ablation row at "balanced" and reports strict/permissive as a
 * supplementary appendix.
 */
export function makeStage1Detector(sensitivity: Sensitivity = "balanced"): Detector {
  return (text: string) => {
    const result = runStage1Heuristics(text, { sensitivity });
    return {
      verdict: result.verdict,
      resolvedAtStage: 1,
      signals: { truncatedScan: result.truncatedScan },
      ruleHits: result.ruleHits,
    };
  };
}

export const stage1Balanced: Detector = makeStage1Detector("balanced");
export const stage1Strict: Detector = makeStage1Detector("strict");
export const stage1Permissive: Detector = makeStage1Detector("permissive");
