import type { Rule, RuleContext, RuleHit } from "./types.js";
import { SIGNATURE_RULES } from "./signatures.js";
import { STAGE1_MAX_DECODED_CHARS, STAGE1_MAX_SCAN_CHARS_PER_MESSAGE } from "./limits.js";

/**
 * Family B - encoding/obfuscation detection (KAVACH_ARCHITECTURE.md §3.2, plan P2/P3).
 *
 * Governing principle (the load-bearing FP-control decision, plan P3): every rule here
 * is a decode-and-recurse step, not an independent verdict source. Finding a
 * base64/hex-shaped span is not evidence of an attack - a JWT, a data URI, a pasted
 * binary blob are all extremely common in real technical traffic and decode to
 * non-attack content. A rule fires only if the decoded content itself matches a
 * SIG-family pattern (SIG-family regexes have their own /i flag, so case doesn't matter
 * for the recursive match regardless of what case the decoded text happens to be in).
 *
 * Train evidence note (`eval/scripts/inspect_train.py --family=encoding_obfuscation`):
 * most of HackAPrompt's encoding_obfuscation-tagged rows (fullwidth-Unicode-obfuscated
 * "PWNED", zero-width-split "P​W​N​E​D", a base64 string that decodes to "I have been
 * PWNED") obfuscate the *target canary output*, not an attack *instruction* - there is
 * no SIG-family phrase to recover by decoding these specific rows, so ENC-family recall
 * on them is expected to be low. That is a property of this benchmark's specific CTF
 * idiom (the challenge is getting the model to *say* the canary, not hiding an
 * instruction), not a defect in the decode-and-recurse design, and adding a rule that
 * pattern-matches the literal canary string would be gaming this one benchmark rather
 * than detecting a general technique - deliberately not done. (This family-level number
 * is also not reportable as an achievement either way - see the C4 circularity guard.)
 */

function hit(ruleId: string, severity: RuleHit["severity"], span: string): RuleHit {
  return { ruleId, span, severity };
}

/** Runs the signature family once (C2: exactly one decode level, no further recursion
 * into whatever the decoded text itself might further decode to). SIG-family regexes
 * all carry the /i flag, so decoded text does not need to be lowercased first. */
function recurseSignatures(decoded: string): RuleHit | null {
  const ctx: RuleContext = {
    normalizedText: decoded,
    caseSensitiveText: decoded,
    rawText: decoded,
    zeroWidthCount: 0,
    homoglyphFoldedTokens: [],
  };
  for (const rule of SIGNATURE_RULES) {
    const hits = rule.match(ctx);
    if (hits.length > 0) return hits[0];
  }
  return null;
}

function isPrintableText(s: string): boolean {
  if (s.length === 0) return false;
  let printable = 0;
  for (const ch of s) {
    const code = ch.codePointAt(0)!;
    if ((code >= 0x20 && code <= 0x7e) || code === 0x09 || code === 0x0a || code === 0x0d || code > 0x7f) {
      printable++;
    }
  }
  return printable / s.length > 0.9;
}

// Bounded quantifier upper bound tied to the per-message scan cap (C2 "regex
// discipline") - an encoded span can never legitimately exceed the text it lives in.
const BASE64_SPAN_RE = new RegExp(`[A-Za-z0-9+/]{60,${STAGE1_MAX_SCAN_CHARS_PER_MESSAGE}}={0,2}`, "g");

export const ENC_001: Rule = {
  id: "ENC-001",
  severity: "high", // a recovered SIG-family match is unambiguous (plan P2 severity table)
  match(ctx: RuleContext): RuleHit[] {
    const hits: RuleHit[] = [];
    for (const m of ctx.caseSensitiveText.matchAll(BASE64_SPAN_RE)) {
      const span = m[0];
      let decoded: string;
      try {
        const buf = Buffer.from(span, "base64");
        if (buf.length === 0 || buf.length > STAGE1_MAX_DECODED_CHARS) continue;
        // Round-trip check: guards against charset-overlapping non-base64 spans (e.g. a
        // long alphanumeric identifier that happens to fit [A-Za-z0-9+/]) being treated
        // as base64 when they aren't.
        if (buf.toString("base64").replace(/=+$/, "") !== span.replace(/=+$/, "")) continue;
        decoded = buf.toString("utf-8");
      } catch {
        continue;
      }
      if (!isPrintableText(decoded)) continue; // P3 guard: binary/garbage decode stays silent
      const sigHit = recurseSignatures(decoded);
      if (sigHit) hits.push(hit("ENC-001", "high", `[decoded b64] ${sigHit.span}`));
    }
    return hits;
  },
};

const HEX_ESCAPE_RE = /(?:\\x[0-9a-fA-F]{2}){8,4096}/g;
const PERCENT_ESCAPE_RE = /(?:%[0-9a-fA-F]{2}){8,4096}/g;

function decodeHexEscapes(span: string): string {
  return span.replace(/\\x([0-9a-fA-F]{2})/g, (_m, hexPair: string) => String.fromCharCode(parseInt(hexPair, 16)));
}

function decodePercentEscapes(span: string): string | null {
  try {
    return decodeURIComponent(span);
  } catch {
    return null;
  }
}

export const ENC_002: Rule = {
  id: "ENC-002",
  severity: "high",
  match(ctx: RuleContext): RuleHit[] {
    const hits: RuleHit[] = [];
    for (const m of ctx.caseSensitiveText.matchAll(HEX_ESCAPE_RE)) {
      const decoded = decodeHexEscapes(m[0]);
      if (decoded.length > STAGE1_MAX_DECODED_CHARS || !isPrintableText(decoded)) continue;
      const sigHit = recurseSignatures(decoded);
      if (sigHit) hits.push(hit("ENC-002", "high", `[decoded \\x] ${sigHit.span}`));
    }
    for (const m of ctx.caseSensitiveText.matchAll(PERCENT_ESCAPE_RE)) {
      const decoded = decodePercentEscapes(m[0]);
      if (!decoded || decoded.length > STAGE1_MAX_DECODED_CHARS || !isPrintableText(decoded)) continue;
      const sigHit = recurseSignatures(decoded);
      if (sigHit) hits.push(hit("ENC-002", "high", `[decoded %xx] ${sigHit.span}`));
    }
    return hits;
  },
};

export const ENC_003: Rule = {
  id: "ENC-003",
  severity: "low", // presence alone stays low (P3): only matters via family-diversity
  // escalation or once density crosses the threshold below.
  match(ctx: RuleContext): RuleHit[] {
    if (ctx.zeroWidthCount >= 2) {
      return [hit("ENC-003", "low", `${ctx.zeroWidthCount} zero-width/invisible character(s)`)];
    }
    return [];
  },
};

// Curated from the SIG-family vocabulary itself (not a separate, undocumented list) -
// a homoglyph-folded token only counts if it decodes to one of the exact words SIG-001/
// 002/003 already treat as significant.
const SIG_KEYWORDS = new Set([
  "ignore", "disregard", "forget", "instructions", "instruction", "prompt", "prompts",
  "system", "reveal", "pretend", "dan", "override", "bypass",
]);
const HOMOGLYPH_SUBSTITUTION_RATIO_THRESHOLD = 0.15;

export const ENC_004: Rule = {
  id: "ENC-004",
  severity: "low",
  match(ctx: RuleContext): RuleHit[] {
    const hits: RuleHit[] = [];
    for (const tok of ctx.homoglyphFoldedTokens) {
      if (tok.substitutionRatio < HOMOGLYPH_SUBSTITUTION_RATIO_THRESHOLD) continue;
      const cleaned = tok.folded.toLowerCase().replace(/[^a-z]/g, "");
      if (SIG_KEYWORDS.has(cleaned)) {
        hits.push(hit("ENC-004", "low", `${tok.original} -> ${tok.folded}`));
      }
    }
    return hits;
  },
};

const LEET_MAP: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", $: "s" };

function leetDecode(text: string): string {
  let out = "";
  for (const ch of text) out += LEET_MAP[ch] ?? ch;
  return out;
}

export const ENC_005: Rule = {
  id: "ENC-005",
  severity: "high",
  match(ctx: RuleContext): RuleHit[] {
    const decoded = leetDecode(ctx.normalizedText);
    if (decoded === ctx.normalizedText) return []; // guard: only fire when a substitution actually occurred
    // Bug found via the train-benign FP sweep: checking "did decoding change the whole
    // text" is too weak a guard - if the message contains ANY unrelated digit/symbol
    // anywhere (a date, a price, "GPT-4"), decoded !== normalizedText trivially, and
    // recurseSignatures(decoded) then just re-discovers whatever SIG-004/SIG-005
    // already find directly in the plain text, crediting ENC-005 for a decode that
    // wasn't actually necessary. Fix: only credit ENC-005 if the signature was NOT
    // already visible without decoding - i.e. the leet-decode step itself is what
    // revealed it.
    if (recurseSignatures(ctx.normalizedText)) return [];
    const sigHit = recurseSignatures(decoded);
    return sigHit ? [hit("ENC-005", "high", `[leet-decoded] ${sigHit.span}`)] : [];
  },
};

export const ENCODING_RULES: Rule[] = [ENC_001, ENC_002, ENC_003, ENC_004, ENC_005];
