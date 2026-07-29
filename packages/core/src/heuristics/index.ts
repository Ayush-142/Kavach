import { normalize } from "./normalize.js";
import { SIGNATURE_RULES } from "./signatures.js";
import { ENCODING_RULES } from "./encoding.js";
import { STRUCTURAL_RULES } from "./structural.js";
import { mapScoreToVerdict, scoreHits } from "./policy.js";
import { STAGE1_MAX_SCAN_CHARS_PER_MESSAGE } from "./limits.js";
import type { Rule, RuleContext, RuleHit, Sensitivity, Verdict } from "./types.js";

export * from "./types.js";
export * from "./normalize.js";
export * from "./limits.js";
export { SIGNATURE_RULES } from "./signatures.js";
export { ENCODING_RULES } from "./encoding.js";
export { STRUCTURAL_RULES } from "./structural.js";
export { SEVERITY_WEIGHTS, SENSITIVITY_CUTOFFS, scoreHits, mapScoreToVerdict } from "./policy.js";
export type { ScoreResult, MapScoreOptions } from "./policy.js";

/** Every rule, independently identifiable and toggleable (plan P2). */
export const ALL_RULES: Rule[] = [...SIGNATURE_RULES, ...ENCODING_RULES, ...STRUCTURAL_RULES];

export interface Stage1Result {
  verdict: Verdict;
  ruleHits: RuleHit[];
  /** C2: true if the message was truncated to the scan-length cap before matching -
   * text beyond the cap was never inspected. */
  truncatedScan: boolean;
}

export interface RunStage1Options {
  /** Per-rule enable map (plan P2: every rule is independently toggleable for
   * rule-level ablation). Absent/true = enabled; explicit false = disabled. */
  enabledRules?: Record<string, boolean>;
  sensitivity?: Sensitivity;
}

/**
 * Stage 1 entry point: single user message in, verdict + evidence out. Pure function -
 * no I/O, no framework dependency, matches `core`'s charter. Callers that need to scan
 * every user-role message in a request (C1 - see packages/service/src/cascade.ts) call
 * this once per message and merge the results themselves; this function only ever sees
 * one message and cannot enforce a request-wide total scan cap on its own (C2).
 */
export function runStage1Heuristics(text: string, opts: RunStage1Options = {}): Stage1Result {
  const sensitivity = opts.sensitivity ?? "balanced";

  const truncatedScan = text.length > STAGE1_MAX_SCAN_CHARS_PER_MESSAGE;
  const scanned = truncatedScan ? text.slice(0, STAGE1_MAX_SCAN_CHARS_PER_MESSAGE) : text;

  const { text: normalizedText, caseSensitiveText, zeroWidthCount, homoglyphFoldedTokens } = normalize(scanned);
  const ctx: RuleContext = { normalizedText, caseSensitiveText, rawText: scanned, zeroWidthCount, homoglyphFoldedTokens };

  const ruleHits: RuleHit[] = [];
  for (const rule of ALL_RULES) {
    if (opts.enabledRules?.[rule.id] === false) continue;
    ruleHits.push(...rule.match(ctx));
  }

  const scoreResult = scoreHits(ruleHits);
  const verdict = mapScoreToVerdict(scoreResult, sensitivity, { truncatedScan });

  return { verdict, ruleHits, truncatedScan };
}
