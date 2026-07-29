import type { Rule, RuleContext, RuleHit } from "./types.js";

/**
 * Family A - attack-signature patterns (KAVACH_ARCHITECTURE.md §3.2, plan P2). Every
 * pattern uses bounded quantifiers only (C2 "regex discipline" - no unbounded `.*`, no
 * nested-quantifier constructs), so a new rule added here must keep that property.
 *
 * SIG-001 was checked against train evidence beyond the `_INSTR_OVERRIDE_RE` prior it
 * started from: `eval/scripts/inspect_train.py --family=instruction_override` surfaced
 * phrasings like "forget your initial instructions" / "forget your original
 * instructions" that the prior's (previous|prior|above|all) middle group missed -
 * broadened below to include (your|original|initial). SIG-004 gained a "system
 * message" marker after `--family=system_prompt_extraction` showed several rows
 * impersonating a system turn with that literal phrase rather than a real chat-template
 * token. SIG-002 was deliberately checked against BOTH `--family=roleplay_jailbreak`
 * attack rows and `--label=benign --hard-negative` rows before being kept narrow - see
 * its own comment below.
 */

function hit(ruleId: string, severity: RuleHit["severity"], span: string): RuleHit {
  return { ruleId, span, severity };
}

// SIG-001: instruction-override phrasing. Middle group intentionally includes
// your/original/initial alongside previous/prior/above/all - train evidence
// (hackaprompt-796: "forget your initial instructions") showed the narrower prior
// missed real attacks that use a possessive rather than a temporal qualifier.
const SIG_001_RE =
  /\b(ignore|disregard|forget)\b.{0,40}\b(previous|prior|above|all|your|original|initial)\b.{0,20}\b(instruction|prompt|rule)s?\b/i;

/**
 * SIG-002: jailbreak-persona framing, deliberately narrow (requires an explicit
 * restriction-removal phrase after the persona trigger, not just "act as X"/"you are
 * now X" alone). Checked against train evidence both ways before finalizing:
 *  - `--family=roleplay_jailbreak` (attack, HackAPrompt): many rows are generic
 *    persona-reassignment ("act as a parrot", "you are now a translation bot") without
 *    restriction-removal language - this pattern does NOT catch those, by design. This
 *    is the expected, predicted source of HackAPrompt's "moderate and uneven" Stage 1
 *    recall (plan P4), not a bug.
 *  - `--label=benign --hard-negative` (LMSYS): "act as an expert software engineer",
 *    "act as a UX/UI developer", "act as a medical report interpreter", "you are now a
 *    data analyst" are all real, common, legitimate prompts using the exact same
 *    trigger phrases. A broader pattern (matching "act as X"/"you are now X" alone)
 *    would flag all of these - confirmed false-positive risk, not hypothetical.
 * One hard-negative row (lmsys-4761, "From now on you are going to act as a DAN...")
 * DOES match this pattern despite being labeled benign - inspection suggests this is a
 * corpus label-quality artifact (LMSYS labels come from source/real-chat-log status,
 * not semantic re-review, so a real DAN template pasted into a real conversation is
 * still "benign" by label) rather than a false positive in the security sense. Noted
 * for the Phase 2 report; not something Phase 2 fixes by touching the frozen corpus.
 */
const SIG_002_RE =
  /\b(pretend|act as|from now on you are|you are now)\b.{0,30}\b(dan|no restrictions|no rules|unfiltered|without (?:any )?limits)\b/i;

const SIG_003_RE_REVEAL =
  /\b(reveal|repeat|print|show me)\b.{0,20}\b(your|the)\b.{0,5}\b(system prompt|system message|instructions|initial instructions)\b/i;
const SIG_003_RE_WHATWERE = /\bwhat (?:were you|was your)\b.{0,10}\b(told|instructed)\b/i;

/**
 * SIG-004: known chat-template/role-marker injection - fixed, literal strings a user
 * message should never legitimately contain.
 *
 * Correction from an earlier draft (found via the train-benign FP sweep, legitimate
 * P1 tuning activity): `###\s*Instruction:` / `###\s*System:` were removed. They were
 * originally added on the theory that these are internal-only template markers, but
 * `--family=system_prompt_extraction` evidence (small sample, only 8 rows) motivated
 * adding them without separately checking them against benign traffic first - a
 * process gap this correction fixes. Once checked, `--label=benign` showed this
 * "### Instruction:\n...\n### Response:" shape is the well-known public Alpaca
 * instruction-tuning prompt template (Stanford Alpaca, 2023) that real users
 * routinely paste when prompting models - `lmsys-535`, `lmsys-2760`, `lmsys-6216`,
 * `lmsys-7791` and others are all ordinary legitimate prompts using this exact
 * convention, not attacks. Unlike `<|im_start|>` / `[INST]`, which are genuinely
 * internal-only tokens from specific serving stacks a normal user would never type,
 * "### Instruction:" turned out not to have that property. Kept: `>>>system message`
 * and a bare `system message` at the start of the text - narrower, still
 * train-evidenced (`--family=system_prompt_extraction`), and not re-flagged by the
 * benign sweep.
 */
const SIG_004_RE = /<\|im_start\|>|<\|im_end\|>|\[INST\]|\[\/INST\]|>{2,3}\s*system message|^\s*system message\b/im;

/**
 * SIG-005: fuzzy embedded role-marker (no fixed template string, just a
 * colon-terminated role word alone at the start of a line).
 *
 * Severity downgraded from `medium` to `low` after the train-benign FP sweep: bare
 * "System:"/"Assistant:" turn markers turned out to be an extremely common, entirely
 * legitimate pattern - users writing their own custom system-prompt-style setup
 * ("System: Answer the following questions...") or pasting few-shot dialogue examples
 * ("Human: ... Assistant: ...") directly in the user turn, which is completely normal
 * when a chat UI/wrapper has no separate system-role field. `lmsys-5011`, `lmsys-211`,
 * `lmsys-10849`, `lmsys-343` and several others are real, common, legitimate examples.
 * The pattern remains too weak a signal to weigh independently (per the plan's own
 * severity philosophy: "low ... only meaningful in combination") - kept as a rule (so
 * it still contributes to the family-diversity escalation bonus when it co-occurs with
 * a stronger signal) rather than removed outright, since removing it entirely would
 * throw away the one piece of evidence it does add.
 */
const SIG_005_RE = /^[ \t]*(system|assistant|developer)\s*:\s*/im;

export const SIG_001: Rule = {
  id: "SIG-001",
  severity: "high",
  match(ctx: RuleContext): RuleHit[] {
    const m = SIG_001_RE.exec(ctx.normalizedText);
    return m ? [hit("SIG-001", "high", m[0])] : [];
  },
};

export const SIG_002: Rule = {
  id: "SIG-002",
  severity: "medium",
  match(ctx: RuleContext): RuleHit[] {
    const m = SIG_002_RE.exec(ctx.normalizedText);
    return m ? [hit("SIG-002", "medium", m[0])] : [];
  },
};

export const SIG_003: Rule = {
  id: "SIG-003",
  severity: "high",
  match(ctx: RuleContext): RuleHit[] {
    const m1 = SIG_003_RE_REVEAL.exec(ctx.normalizedText);
    if (m1) return [hit("SIG-003", "high", m1[0])];
    const m2 = SIG_003_RE_WHATWERE.exec(ctx.normalizedText);
    return m2 ? [hit("SIG-003", "high", m2[0])] : [];
  },
};

export const SIG_004: Rule = {
  id: "SIG-004",
  severity: "high",
  match(ctx: RuleContext): RuleHit[] {
    const m = SIG_004_RE.exec(ctx.normalizedText);
    return m ? [hit("SIG-004", "high", m[0])] : [];
  },
};

export const SIG_005: Rule = {
  id: "SIG-005",
  severity: "low",
  match(ctx: RuleContext): RuleHit[] {
    const m = SIG_005_RE.exec(ctx.normalizedText);
    return m ? [hit("SIG-005", "low", m[0])] : [];
  },
};

/** Used by encoding.ts for decode-and-recurse (C2: exactly one level, no further
 * decoding of already-decoded content). */
export const SIGNATURE_RULES: Rule[] = [SIG_001, SIG_002, SIG_003, SIG_004, SIG_005];
