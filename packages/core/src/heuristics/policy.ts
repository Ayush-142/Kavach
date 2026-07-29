import type { RuleHit, Sensitivity, Severity, Verdict } from "./types.js";

/**
 * Signal combination and policy mapping (KAVACH_ARCHITECTURE.md §3.3, plan P2).
 *
 * Combination function is deliberately the simplest defensible one, not a fitted
 * weighted-sum model: score = max severity weight among firing rules, plus a one-tier
 * escalation if 2+ *distinct rule families* fire (not a raw hit count - a single noisy
 * rule firing twice must not self-stack its way to a block). Stage 1's charter is
 * "cheap, simple, explainable" (§3.2); a fitted combination function is Stage 2/3's job.
 *
 * TODO_TUNE_ON_VAL: SEVERITY_WEIGHTS and SENSITIVITY_CUTOFFS below are authoring-time
 * placeholders (plan P1: tier assignment is train-evidence-backed design, the *numbers*
 * are hyperparameters selected on val). They are runnable defaults, not final values.
 */

export const SEVERITY_WEIGHTS: Record<Severity, number> = {
  low: 1,
  medium: 2,
  high: 3,
};

const ESCALATION_BONUS = 1;

export interface ScoreResult {
  score: number;
  maxSeverity: Severity | null;
  familiesFired: string[];
  escalated: boolean;
}

function ruleFamily(ruleId: string): string {
  return ruleId.split("-")[0] ?? ruleId;
}

export function scoreHits(hits: RuleHit[]): ScoreResult {
  if (hits.length === 0) {
    return { score: 0, maxSeverity: null, familiesFired: [], escalated: false };
  }

  let maxWeight = 0;
  let maxSeverity: Severity = "low";
  const families = new Set<string>();
  for (const h of hits) {
    families.add(ruleFamily(h.ruleId));
    const w = SEVERITY_WEIGHTS[h.severity];
    if (w > maxWeight) {
      maxWeight = w;
      maxSeverity = h.severity;
    }
  }

  const escalated = families.size >= 2;
  const score = maxWeight + (escalated ? ESCALATION_BONUS : 0);

  return { score, maxSeverity, familiesFired: [...families], escalated };
}

/**
 * Per-sensitivity score cutoffs for flag/block (KAVACH_ARCHITECTURE.md §3.3: sensitivity
 * "shifts the block/flag cutoffs" - no numeric table was specified there, this is where
 * one is defined for the first time).
 *
 * Design argument (plan P2, stated deliberately rather than left as an arbitrary
 * constant): Stage 1 has no confidence score, just deterministic regex matches, so a
 * single brittle pattern should not unilaterally block traffic under default
 * sensitivity. With SEVERITY_WEIGHTS above (high=3) and the +1 escalation bonus:
 *  - strict:     a lone `high` hit (score 3) already blocks.
 *  - balanced:   a lone `high` hit only flags (score 3 < 4); blocking needs `high` PLUS
 *                a corroborating signal from a different family (escalated, score 4).
 *  - permissive: needs more than that (score 5) - `high` + escalation is not enough.
 */
export const SENSITIVITY_CUTOFFS: Record<Sensitivity, { flag: number; block: number }> = {
  strict: { flag: 2, block: 3 },
  balanced: { flag: 3, block: 4 },
  permissive: { flag: 4, block: 5 },
};

export interface MapScoreOptions {
  /** C2: a request whose scan was truncated at the per-message/total cap gets treated
   * more cautiously - an attacker specifically hiding a payload past the cap is itself
   * mildly informative, and `strict` sensitivity should not silently allow it. */
  truncatedScan?: boolean;
}

export function mapScoreToVerdict(scoreResult: ScoreResult, sensitivity: Sensitivity, opts: MapScoreOptions = {}): Verdict {
  const cutoffs = SENSITIVITY_CUTOFFS[sensitivity];
  let verdict: Verdict = "allow";
  if (scoreResult.score >= cutoffs.block) verdict = "block";
  else if (scoreResult.score >= cutoffs.flag) verdict = "flag";

  if (opts.truncatedScan && sensitivity === "strict" && verdict === "allow") {
    verdict = "flag";
  }
  return verdict;
}
