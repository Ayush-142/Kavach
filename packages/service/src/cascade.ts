import { runStage1Heuristics, STAGE1_MAX_SCAN_CHARS_TOTAL, type RuleHit, type Sensitivity } from "@kavach/core";

export type Verdict = "allow" | "flag" | "block";

export interface CascadeResult {
  verdict: Verdict;
  resolvedAtStage: 1;
  ruleHits: RuleHit[];
  truncatedScan: boolean;
}

const VERDICT_SEVERITY_ORDER: Record<Verdict, number> = { allow: 0, flag: 1, block: 2 };

/**
 * Extracts the text of every user-role message from a parsed OpenAI-compatible
 * `messages` array, in order. Message `content` is normally a string, but the
 * OpenAI-compatible vision format allows an array of content parts - only text parts
 * are scanned (image parts are out of scope for Stage 1).
 */
export function extractUserMessageTexts(body: unknown): string[] {
  const messages = (body as { messages?: unknown })?.messages;
  if (!Array.isArray(messages)) return [];

  const texts: string[] = [];
  for (const m of messages) {
    if (typeof m !== "object" || m === null) continue;
    const msg = m as { role?: unknown; content?: unknown };
    if (msg.role !== "user") continue;

    if (typeof msg.content === "string") {
      texts.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      const textParts = msg.content
        .filter((p): p is { type: string; text: string } => typeof p === "object" && p !== null && (p as { type?: unknown }).type === "text")
        .map((p) => p.text);
      if (textParts.length > 0) texts.push(textParts.join("\n"));
    }
  }
  return texts;
}

/**
 * Stage 1 only (Phase 2 - Stage 2/3 don't exist yet). C1 (Phase 2 review): scans
 * EVERY user-role message in the request, not just the last one - a single request
 * where the attacker puts the payload in an earlier message and an innocent final
 * message is not a multi-turn attack (that's Phase 8's cross-*request* tracking
 * scope), it's the first thing anyone probing the gateway tries. Request-level verdict
 * is the worst (block > flag > allow) of any message's verdict; `system`/`assistant`
 * content is not scanned this phase (see KAVACH_ARCHITECTURE.md §8).
 *
 * C2: enforces the request-wide STAGE1_MAX_SCAN_CHARS_TOTAL cap across all messages,
 * on top of core's own per-message cap - a message beyond the exhausted budget goes
 * entirely unscanned rather than the cascade silently reading unbounded text.
 */
export function runStage1Cascade(userMessageTexts: string[], sensitivity: Sensitivity): CascadeResult {
  let remainingBudget = STAGE1_MAX_SCAN_CHARS_TOTAL;
  let worstVerdict: Verdict = "allow";
  const allHits: RuleHit[] = [];
  let anyTruncated = false;

  userMessageTexts.forEach((text, messageIndex) => {
    if (remainingBudget <= 0) {
      anyTruncated = true;
      return;
    }

    const scanned = text.length > remainingBudget ? text.slice(0, remainingBudget) : text;
    if (scanned.length < text.length) anyTruncated = true;
    remainingBudget -= scanned.length;

    const result = runStage1Heuristics(scanned, { sensitivity });
    if (result.truncatedScan) anyTruncated = true;

    for (const hit of result.ruleHits) {
      allHits.push({ ...hit, messageIndex });
    }
    if (VERDICT_SEVERITY_ORDER[result.verdict] > VERDICT_SEVERITY_ORDER[worstVerdict]) {
      worstVerdict = result.verdict;
    }
  });

  // C2: mirrors core's own per-message policy - a request-wide truncated scan should
  // not silently resolve to "allow" under strict sensitivity.
  if (anyTruncated && sensitivity === "strict" && worstVerdict === "allow") {
    worstVerdict = "flag";
  }

  return { verdict: worstVerdict, resolvedAtStage: 1, ruleHits: allHits, truncatedScan: anyTruncated };
}
