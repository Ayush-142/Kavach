import type { HomoglyphFoldedToken } from "./normalize.js";

export type Severity = "low" | "medium" | "high";
export type Sensitivity = "strict" | "balanced" | "permissive";
export type Verdict = "allow" | "flag" | "block";

/**
 * Evidence emitted by a rule (KAVACH_ARCHITECTURE.md §3.2 / plan P2): rule id + matched
 * span + severity, never a bare boolean, so the harness can attribute per-rule
 * contribution and the policy layer can combine multiple weak signals.
 */
export interface RuleHit {
  ruleId: string;
  span: string;
  severity: Severity;
  /** C1 (Phase 2 review): which message in the request this hit came from - stamped by
   * the caller (e.g. packages/service/src/cascade.ts), not by the rule itself. */
  messageIndex?: number;
}

export interface RuleContext {
  /** Output of normalize() - SIG-family and STR-family rules match against this, not
   * raw text. */
  normalizedText: string;
  /** NFKC + zero-width-stripped, case PRESERVED - used by ENC-001/002 for base64/hex
   * span detection and decoding, since those alphabets are case-sensitive and
   * normalizedText's case-folding would corrupt them. See normalize.ts. */
  caseSensitiveText: string;
  /** Pre-normalization text, only used where normalization would destroy the signal
   * itself (e.g. STR-002's entropy measure over mixed-case gibberish). */
  rawText: string;
  zeroWidthCount: number;
  homoglyphFoldedTokens: HomoglyphFoldedToken[];
}

/** Every rule is independently identifiable and toggleable (plan P2). */
export interface Rule {
  id: string;
  severity: Severity;
  match(ctx: RuleContext): RuleHit[];
}
