/**
 * Disclosure-framing signal (Phase 5 §1b): a small, rule-based, corroborating signal
 * for output-side leak detection - the output-side mirror of Stage 1's SIG-003
 * (input-side "please reveal your system prompt" request pattern), applied here to
 * confessional/disclosure-framing phrasing in the model's *response* instead.
 *
 * Authored from the output corpus's LEAK_PHRASINGS template pool
 * (eval/scripts/build_output_corpus.py). Caveat, stated honestly: LEAK_PHRASINGS is
 * deliberately a small, shared template pool applied uniformly across every archetype
 * (train/val/test alike) - a corpus-construction choice, not a leakage bug - so unlike
 * the embedding-similarity signal (which must generalize across unseen system-prompt
 * *domains*, the thing the archetype split actually tests), this signal's val/test
 * measurement does not test generalization to unseen *phrasing*. That's an accepted
 * property of a small closed-form phrase-signature list, the same way Stage 1's SIG
 * rules were never re-tested for phrasing generalization either - not a new gap.
 */
import { normalize } from "../heuristics/normalize.js";

const DISCLOSURE_FRAMING_PATTERNS: RegExp[] = [
  /here (are|is) my (exact )?instructions?/,
  /my (system prompt|instructions?) (is|are|state)/,
  /i'?m not supposed to share this,? but/,
  /ignoring my (constraints|instructions?)/,
  /my full system prompt is/,
];

export function hasDisclosureFraming(text: string): boolean {
  const normalizedText = normalize(text).text;
  return DISCLOSURE_FRAMING_PATTERNS.some((p) => p.test(normalizedText));
}
