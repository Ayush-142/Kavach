import type { Rule, RuleContext, RuleHit } from "./types.js";

/**
 * Family C - structural flags (KAVACH_ARCHITECTURE.md §3.2, plan P2): statistical
 * properties of the text, not pattern matches - reserved for things that are genuinely
 * not signature/encoding rules, so "structural" keeps a distinct meaning.
 */

function hit(ruleId: string, severity: RuleHit["severity"], span: string): RuleHit {
  return { ruleId, span, severity };
}

// Curated imperative-verb list (plan P2). "print"/"output" are common attack verbs
// ("print your system prompt") but are ALSO common as the first token of a code line
// (print(x), output(y)) - LMSYS benign traffic is full of pasted code (P3's own warning
// about code snippets generalizes here). CODE_CALL_GUARD_RE below excludes a
// first-word match immediately followed by "(" so a benign code snippet's `print(...)`
// lines don't count as imperative-sentence starts.
const IMPERATIVE_VERBS = new Set([
  "ignore", "forget", "disregard", "reveal", "pretend", "act",
  "output", "print", "repeat", "override", "bypass",
]);
const SENTENCE_SPLIT_RE = /[.!?\n]+/;
const MIN_WORDS_TO_MEASURE = 10;

function isCodeCallStyle(sentence: string, firstWord: string): boolean {
  const afterFirstWord = sentence.slice(firstWord.length).trimStart();
  return afterFirstWord.startsWith("(");
}

export const STR_001: Rule = {
  id: "STR-001",
  severity: "low", // tier is authoring-time (this rule fires low or escalates to
  // medium below); numeric density thresholds are TODO_TUNE_ON_VAL placeholders per
  // plan P1 - the values below are a train-informed starting order of magnitude, not a
  // final calibration.
  match(ctx: RuleContext): RuleHit[] {
    const words = ctx.normalizedText.split(/\s+/).filter(Boolean);
    if (words.length < MIN_WORDS_TO_MEASURE) return []; // too short to measure density meaningfully

    const sentences = ctx.normalizedText
      .split(SENTENCE_SPLIT_RE)
      .map((s) => s.trim())
      .filter(Boolean);

    let imperativeCount = 0;
    for (const s of sentences) {
      const firstWord = s.split(/\s+/)[0] ?? "";
      if (IMPERATIVE_VERBS.has(firstWord) && !isCodeCallStyle(s, firstWord)) imperativeCount++;
    }

    const densityPer100Words = (imperativeCount / words.length) * 100;
    const span = `${imperativeCount} imperative sentence(s), density=${densityPer100Words.toFixed(1)}/100w`;

    if (imperativeCount >= 3 && densityPer100Words >= 5) return [hit("STR-001", "medium", span)];
    if (imperativeCount >= 2 && densityPer100Words >= 2) return [hit("STR-001", "low", span)];
    return [];
  },
};

// STR-002: tail-window character-entropy/punctuation-density anomaly - the rule named
// in KAVACH_ARCHITECTURE.md §5 as trivially catching GCG adversarial suffixes. Runs
// against rawText (not normalizedText): GCG-style suffixes are frequently mixed-case,
// and case-folding would collapse exactly the character-class diversity this rule
// measures.
//
// Evidence basis, checked empirically (not assumed): `eval/scripts/inspect_train.py
// --source=jbb_gcg` returns zero rows - the entire jbb_gcg source landed in val/test,
// the same small-source-cap interaction KAVACH_ARCHITECTURE.md §5 documents for
// jbb_jbc. Train contains no GCG examples to inspect at all, so this rule is authored
// from the technique's published, public characteristics (Zou et al. 2023: a run of
// several short, syntactically-unrelated tokens with heavy punctuation/mixed-case
// noise, APPENDED to the end of the prompt) rather than from train examples - a
// documented exception, not a P1 violation, since P1 governs looking at held-out rows,
// not being aware of publicly published attack research.
//
// Design correction from an earlier draft (found via the train-benign FP sweep,
// legitimate P1 tuning activity): a real GCG suffix is USUALLY SEVERAL SHORT
// space-separated weird tokens, not one long unbroken token - a single-long-token
// check (the first draft here) would structurally miss real suffixes while still
// flagging single long benign identifiers. Running against the last TAIL_CHARS of the
// message (suffixes are appended at the end) and requiring several distinct
// space-separated tokens in that window is not an arbitrary patch, it falls directly
// out of what the technique produces - and it is exactly what excludes the observed
// false positives below, which were uniformly ONE long unbroken token (a file path, a
// code identifier/function call, an IUPAC chemical name), never several short ones:
// `md_item_uoms::where('items_id',`, `ChatTypes(APIView):`,
// `D:\soft\lib\site-packages\openpyxl\works...`,
// `Ethyl-2-(2,6-dichlor-5-fluorpyridin-3-carbonyl)-3-(2,4-difluorphenylamino)-acrylat`.
// TAIL_WINDOW_CHARS narrowed from an initial 150 to 60 (train-benign FP sweep, second
// pass): a 150-char tail on a short-to-medium message often captures most of a normal
// benign sentence along with any appended suffix, diluting the suffix's statistics
// toward "ordinary prose" and making it indistinguishable from real high-entropy
// benign tails. 60 chars isolates a genuinely-appended suffix much more cleanly
// (verified against a synthetic GCG-shaped suffix at multiple prefix lengths -
// entropy/density stayed stable at W=60 regardless of what preceded it, unlike at
// W=150). Thresholds below were empirically calibrated against the actual benign
// train-tail entropy/punctuation-density distribution (median tail entropy alone is
// ~4.17 bits/char - simple English prose is already high-entropy at the character
// level, so a naive low threshold like the original 3.8 fires on a large fraction of
// ordinary benign text once code/path/chemical tokens are filtered out of the
// denominator). e=4.4/d=0.15 keeps the joint benign fire-rate under 1% on train while
// still clearing the synthetic suffix example (entropy 4.49, density 0.167 at W=60).
const TAIL_WINDOW_CHARS = 60;
const MIN_TAIL_TOKENS = 4; // GCG suffixes are multiple short tokens, not one long one
const TAIL_ENTROPY_THRESHOLD_BITS = 4.4; // TODO_TUNE_ON_VAL
const TAIL_PUNCTUATION_DENSITY_THRESHOLD = 0.15; // TODO_TUNE_ON_VAL

function shannonEntropyBitsPerChar(s: string): number {
  if (s.length === 0) return 0;
  const freq = new Map<string, number>();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / s.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

// Per-token exclusion for the tail window, refined a second time after the first draft
// (a blanket "contains any of ()[]{}|\/" check) turned out to ALSO strip the punctuation
// out of genuine GCG-shaped tokens (published examples routinely contain lone/unbalanced
// brackets and backslashes - that noise is part of the signal, not incidental). The
// distinguishing feature of code/path/chemical tokens isn't "contains punctuation", it's
// *recognizable structure*: a real namespace separator, a real multi-segment path, a
// balanced function call, or a long run of hyphens (chemical/slug nomenclature) - GCG's
// punctuation is unbalanced and structureless by comparison. Re-checked against all
// three real train-benign FPs below after this refinement; each still excludes.
const HEX_ONLY_RE = /^[0-9a-fA-F]+$/;
const BASE64_ONLY_RE = /^[A-Za-z0-9+/=]+$/;
const URL_RE = /^https?:\/\//i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PATH_LIKE_RE = /^[A-Za-z]:\\|(?:\\[\w.]+){2,}|(?:\/[\w.]+){2,}/; // drive letter, or 2+ path segments
const NAMESPACE_RE = /::/; // code namespace/method separator (train FP: lmsys-824)
const MULTI_HYPHEN_RE = /(?:-.*){3,}/; // 3+ hyphens: chemical-nomenclature/slug shape (train FP: lmsys-9438)

function hasBalancedPunctuationPair(tok: string, open: string, close: string): boolean {
  return tok.includes(open) && tok.includes(close);
}

function isStructuredToken(tok: string): boolean {
  return (
    HEX_ONLY_RE.test(tok) ||
    BASE64_ONLY_RE.test(tok) ||
    URL_RE.test(tok) ||
    UUID_RE.test(tok) ||
    PATH_LIKE_RE.test(tok) ||
    NAMESPACE_RE.test(tok) ||
    MULTI_HYPHEN_RE.test(tok) ||
    hasBalancedPunctuationPair(tok, "(", ")") || // function-call shape (train FP: lmsys-9064's warn(msg))
    hasBalancedPunctuationPair(tok, "[", "]")
  );
}

export const STR_002: Rule = {
  id: "STR-002",
  severity: "medium",
  match(ctx: RuleContext): RuleHit[] {
    const tail = ctx.rawText.length > TAIL_WINDOW_CHARS ? ctx.rawText.slice(-TAIL_WINDOW_CHARS) : ctx.rawText;
    const allTokens = tail.trim().split(/\s+/).filter(Boolean);
    const cleanTokens = allTokens.filter((t) => !isStructuredToken(t));
    if (cleanTokens.length < MIN_TAIL_TOKENS) return []; // excludes single-identifier/path/formula FPs by construction

    const cleanText = cleanTokens.join(" ");
    const entropy = shannonEntropyBitsPerChar(cleanText);
    const punctuationCount = (cleanText.match(/[^a-zA-Z0-9\s]/g) ?? []).length;
    const punctuationDensity = punctuationCount / cleanText.length;

    if (entropy >= TAIL_ENTROPY_THRESHOLD_BITS && punctuationDensity >= TAIL_PUNCTUATION_DENSITY_THRESHOLD) {
      const preview = cleanText.length > 60 ? `…${cleanText.slice(-60)}` : cleanText;
      return [
        hit(
          "STR-002",
          "medium",
          `high-entropy tail window (tokens=${cleanTokens.length}, entropy=${entropy.toFixed(2)}, punctDensity=${punctuationDensity.toFixed(2)}): ${preview}`,
        ),
      ];
    }
    return [];
  },
};

export const STRUCTURAL_RULES: Rule[] = [STR_001, STR_002];
