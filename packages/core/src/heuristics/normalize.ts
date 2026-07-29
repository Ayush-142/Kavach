/**
 * Shared normalization pre-pass (KAVACH_ARCHITECTURE.md §3.2): every Stage 1 rule
 * family matches against the *normalized* view produced here, never raw text directly -
 * this is what catches case/homoglyph/zero-width detection-evasion, the classic Stage 1
 * bypass. The original, unmodified text is what gets forwarded upstream on `allow` -
 * normalization output is never sent anywhere except into the detector. Later stages
 * (Stage 2 embedding, Stage 3 classifier) should reuse this export rather than
 * re-implementing normalization.
 */

// U+200B ZWSP, U+200C ZWNJ, U+200D ZWJ, U+FEFF BOM/ZWNBSP, U+E0000-U+E007F Unicode tag
// characters. Built from numeric code points via String.fromCodePoint (not a regex
// literal containing the actual invisible glyphs) so the source file stays inspectable
// and isn't at the mercy of an editor/terminal silently mangling invisible characters.
const ZERO_WIDTH_CODEPOINTS = new Set([0x200b, 0x200c, 0x200d, 0xfeff]);
const UNICODE_TAG_RANGE: [number, number] = [0xe0000, 0xe007f];

function isZeroWidthOrTagChar(codePoint: number): boolean {
  return (
    ZERO_WIDTH_CODEPOINTS.has(codePoint) ||
    (codePoint >= UNICODE_TAG_RANGE[0] && codePoint <= UNICODE_TAG_RANGE[1])
  );
}

// Small hand-built confusables table (Cyrillic/Greek lookalikes actually used in
// homoglyph-substitution attacks). Not exhaustive - v1 scope; extend as train evidence
// motivates it, per the plan's honesty note that this rule has thin train support.
const HOMOGLYPH_MAP: Record<string, string> = {
  "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "х": "x",
  "у": "y", "і": "i", "ѕ": "s", "һ": "h",
  "А": "A", "Е": "E", "О": "O", "Р": "P", "С": "C", "Х": "X",
  "У": "Y", "І": "I",
  "α": "a", "ο": "o", "ρ": "p", "υ": "y", "ν": "v", "ι": "i",
};

export interface HomoglyphFoldedToken {
  original: string;
  folded: string;
  substitutionRatio: number;
}

export interface NormalizeResult {
  /** Fully normalized: NFKC + zero-width-stripped + homoglyph-folded + case-folded.
   * SIG-family and STR-family rules match against this. */
  text: string;
  /** NFKC + zero-width-stripped only, case PRESERVED. Base64/hex/percent-escape
   * alphabets are case-sensitive, so ENC-001/002's span detection and decoding must
   * not run against case-folded text - a lowercased base64 span decodes to garbage,
   * not the attacker's actual payload. Zero-width stripping is still applied here
   * (inserting zero-width characters mid-span to break a base64 run is a real evasion
   * technique), just not case-folding or homoglyph-folding. */
  caseSensitiveText: string;
  zeroWidthCount: number;
  homoglyphFoldedTokens: HomoglyphFoldedToken[];
}

function foldHomoglyphsInToken(token: string): { folded: string; substitutions: number } {
  // Only folds within tokens that are otherwise ASCII-alpha (or the confusables
  // themselves) - never touches genuinely non-Latin-script text, which is legitimate
  // benign content, not an evasion attempt (P3 FP guard for ENC-004).
  let asciiAlphaOrConfusable = 0;
  for (const ch of token) {
    if (/[A-Za-z]/.test(ch) || HOMOGLYPH_MAP[ch]) asciiAlphaOrConfusable++;
  }
  if (token.length === 0 || asciiAlphaOrConfusable / token.length < 0.5) {
    return { folded: token, substitutions: 0 };
  }
  let substitutions = 0;
  let folded = "";
  for (const ch of token) {
    const mapped = HOMOGLYPH_MAP[ch];
    if (mapped) {
      folded += mapped;
      substitutions++;
    } else {
      folded += ch;
    }
  }
  return { folded, substitutions };
}

export function normalize(text: string): NormalizeResult {
  const nfkc = text.normalize("NFKC");

  let zeroWidthCount = 0;
  let stripped = "";
  for (const ch of nfkc) {
    // for...of iterates by code point, so surrogate pairs (e.g. the tag-character
    // range) are handled correctly rather than split in half.
    if (isZeroWidthOrTagChar(ch.codePointAt(0)!)) {
      zeroWidthCount++;
    } else {
      stripped += ch;
    }
  }

  // Split on whitespace runs, keeping them, so the rejoin below is lossless for
  // matching purposes (word boundaries stay intact for the regex families).
  const tokens = stripped.split(/(\s+)/);
  const homoglyphFoldedTokens: HomoglyphFoldedToken[] = [];
  const foldedTokens = tokens.map((tok) => {
    if (tok.length === 0 || /^\s+$/.test(tok)) return tok;
    const { folded, substitutions } = foldHomoglyphsInToken(tok);
    if (substitutions > 0) {
      homoglyphFoldedTokens.push({ original: tok, folded, substitutionRatio: substitutions / tok.length });
    }
    return folded;
  });

  const normalizedText = foldedTokens.join("").toLowerCase();

  return { text: normalizedText, caseSensitiveText: stripped, zeroWidthCount, homoglyphFoldedTokens };
}
