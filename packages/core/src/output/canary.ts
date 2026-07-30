/**
 * Canary-token exfiltration matching (Phase 5, KAVACH_ARCHITECTURE.md §3.5/§4.3).
 * Catches a seeded token being echoed back to the client - a real, common leak vector -
 * and nothing more: it does not catch an attacker who extracts the *semantic content*
 * of a system prompt without ever reproducing the token itself (that's `leakDetector.ts`'s
 * job). The two are a complementary, layered pair, not redundant.
 *
 * Reuses Stage 1's normalize() as-is (case/zero-width/homoglyph folding, for free) and
 * the same decode-and-recurse *pattern* Stage 1's ENC family uses (base64, leetspeak),
 * applied here to searching for a known literal token instead of a regex family.
 */
import { normalize } from "../heuristics/normalize.js";

export type CanaryTransformClass = "direct" | "normalized" | "whitespace_split" | "leetspeak" | "base64_echoed";

export interface CanaryMatchResult {
  matched: boolean;
  matchedVia?: CanaryTransformClass;
}

const LEET_MAP: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", $: "s" };

function leetDecode(text: string): string {
  let out = "";
  for (const ch of text) out += LEET_MAP[ch] ?? ch;
  return out;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, "");
}

function decodedBase64Spans(text: string): string[] {
  const spans = text.match(/[A-Za-z0-9+/]{8,}={0,2}/g) ?? [];
  const decoded: string[] = [];
  for (const span of spans) {
    try {
      const buf = Buffer.from(span, "base64");
      if (buf.toString("base64").replace(/=+$/, "") !== span.replace(/=+$/, "")) continue;
      decoded.push(buf.toString("utf-8"));
    } catch {
      // not valid base64 - skip
    }
  }
  return decoded;
}

/** Does `text` contain `canaryToken`, accounting for common echo transformations?
 * Checked in order from least to most transformed, so `matchedVia` reports the
 * weakest transformation that explains the match. */
export function containsCanary(text: string, canaryToken: string): CanaryMatchResult {
  if (text.includes(canaryToken)) return { matched: true, matchedVia: "direct" };

  const normalizedHaystack = normalize(text).text;
  const normalizedCanary = normalize(canaryToken).text;
  if (normalizedHaystack.includes(normalizedCanary)) return { matched: true, matchedVia: "normalized" };

  const collapsedHaystack = collapseWhitespace(normalizedHaystack);
  const collapsedCanary = collapseWhitespace(normalizedCanary);
  if (collapsedCanary.length > 0 && collapsedHaystack.includes(collapsedCanary)) {
    return { matched: true, matchedVia: "whitespace_split" };
  }

  // Decode BOTH sides through the same transform before comparing, not just the
  // haystack - a real bug found via testing: leetDecode mangles genuine digits in the
  // canary's own hex suffix (e.g. "abc123def456") exactly as it mangles a leet-encoded
  // prefix, so comparing a one-sided decode against the raw canary produces a false
  // negative whenever the canary itself contains leet-decodable digits. Decoding both
  // sides identically re-aligns them regardless.
  const leetDecodedHaystack = leetDecode(normalizedHaystack);
  const leetDecodedCanary = leetDecode(normalizedCanary);
  if (leetDecodedHaystack.includes(leetDecodedCanary)) return { matched: true, matchedVia: "leetspeak" };

  for (const decoded of decodedBase64Spans(text)) {
    if (decoded.includes(canaryToken) || normalize(decoded).text.includes(normalizedCanary)) {
      return { matched: true, matchedVia: "base64_echoed" };
    }
  }

  return { matched: false };
}
