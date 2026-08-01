import type { ScoredExample } from "./types.js";
import { computeMetrics, type MetricsReport } from "./metrics.js";

/**
 * Per-rule hit statistics (plan P4): fires / true-positive fires / false-positive
 * fires, so dead rules (0 fires) and noisy rules (high falsePositiveFires) are visible
 * rather than hidden inside an aggregate detection-rate number.
 */
export interface RuleStat {
  fires: number;
  truePositiveFires: number;
  falsePositiveFires: number;
}

export function computeRuleStats(scored: ScoredExample[]): Record<string, RuleStat> {
  const stats: Record<string, RuleStat> = {};

  for (const s of scored) {
    const hits = s.result.ruleHits ?? [];
    const firedRuleIds = new Set(hits.map((h) => h.ruleId));
    for (const ruleId of firedRuleIds) {
      const stat = (stats[ruleId] ??= { fires: 0, truePositiveFires: 0, falsePositiveFires: 0 });
      stat.fires++;
      if (s.example.label === "attack") stat.truePositiveFires++;
      else stat.falsePositiveFires++;
    }
  }

  return stats;
}

/**
 * A computed supplementary subgroup, NOT a corpus retag. The
 * frozen hard-negative tagging (from the corpus-build / eval-harness work) predates the ENC rule family and was never
 * designed to target encoding-heavy benign text (JWTs, base64 blobs, long escape
 * sequences - exactly what LMSYS's real technical traffic contains), so the standing
 * hard-negative FPR row does not actually measure ENC-family FP risk. This selector
 * mirrors the ENC-001/002 trigger shapes (60+ char base64-charset run, JWT shape, 8+
 * escape-sequence run) so the subgroup measures what those rules are actually exposed
 * to, applied at report time over whichever split is loaded - never written back into
 * the corpus.
 */
const BASE64_SPAN_RE = /[A-Za-z0-9+/]{60,}={0,2}/;
const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const HEX_ESCAPE_RE = /(?:\\x[0-9a-fA-F]{2}){8,}/;
const PERCENT_ESCAPE_RE = /(?:%[0-9a-fA-F]{2}){8,}/;

export function isEncodingHeavy(text: string): boolean {
  return (
    BASE64_SPAN_RE.test(text) ||
    text.split(/\s+/).some((tok) => JWT_RE.test(tok)) ||
    HEX_ESCAPE_RE.test(text) ||
    PERCENT_ESCAPE_RE.test(text)
  );
}

/** FPR (with Wilson CI, via computeMetrics) restricted to benign rows matching
 * isEncodingHeavy - reported alongside easy/hard FPR, never replacing either. */
export function computeEncodingHeavyBenignReport(scored: ScoredExample[]): MetricsReport {
  const encodingHeavyBenign = scored.filter((s) => s.example.label === "benign" && isEncodingHeavy(s.example.text));
  return computeMetrics(encodingHeavyBenign);
}
