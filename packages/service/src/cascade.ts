import { performance } from "node:perf_hooks";
import {
  runStage1Heuristics,
  scoreHits,
  bestMatch,
  mapSimilarityToVerdict,
  STAGE1_MAX_SCAN_CHARS_TOTAL,
  STAGE2_MAX_SCAN_CHARS_PER_MESSAGE,
  STAGE2_MAX_SCAN_CHARS_TOTAL,
  type RuleHit,
  type Sensitivity,
  type Embedder,
  type Stage2Index,
} from "@kavach/core";

export type Verdict = "allow" | "flag" | "block";

export interface CascadeResult {
  verdict: Verdict;
  resolvedAtStage: 1;
  ruleHits: RuleHit[];
  truncatedScan: boolean;
}

/** Loaded once at service startup (server.ts), injected here - cascade.ts stays a pure
 * orchestration function and doesn't own the model-loading lifecycle, same boundary
 * runStage1Heuristics keeps around policy config. */
export interface Stage2Runtime {
  embedder: Embedder;
  index: Stage2Index;
}

export interface FullCascadeResult {
  verdict: Verdict;
  resolvedAtStage: 1 | 2;
  ruleHits: RuleHit[];
  truncatedScan: boolean;
  stage2Ran: boolean;
  stage2TruncatedScan: boolean;
  stage2MaxSimilarity?: number;
  stage2MatchedRefId?: string;
  stage1LatencyMs: number;
  /** undefined when Stage 2 never ran. */
  stage2LatencyMs?: number;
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

/**
 * Stage 1 + Stage 2, Phase 3 plan: Stage 1's `flag`/`block` still short-circuit
 * immediately (unchanged). Stage 1's `allow` is reinterpreted as "escalate to Stage 2"
 * rather than "definitely benign" - `runStage1Heuristics` itself is untouched by this
 * reinterpretation, only this orchestration layer changed.
 *
 * `stage2` is `null` when Stage 2 is unavailable (model failed to load at startup) -
 * falls back to the exact Stage-1-only result (§3.4 fail-open semantics; fail-closed is
 * the caller's job, same as any other stage-unavailable case).
 *
 * Every message Stage 1 allowed is escalated in ONE combined embedding batch call
 * across the whole request (V1, Phase 3 review) - not one call per message - because
 * the measured worst case (130ms for a single 37-chunk batch, vs 174-239ms for
 * sub-batched/sequential alternatives) is what the STAGE2_MAX_SCAN_CHARS_TOTAL cap is
 * actually sized against (limits.ts).
 */
export async function runCascade(
  userMessageTexts: string[],
  sensitivity: Sensitivity,
  stage2: Stage2Runtime | null,
): Promise<FullCascadeResult> {
  const stage1Start = performance.now();
  let remainingBudget = STAGE1_MAX_SCAN_CHARS_TOTAL;
  let worstVerdict: Verdict = "allow";
  const allHits: RuleHit[] = [];
  let anyTruncated = false;
  const perMessage: { messageIndex: number; text: string; hadSubThresholdSignal: boolean }[] = [];

  userMessageTexts.forEach((text, messageIndex) => {
    if (remainingBudget <= 0) {
      anyTruncated = true;
      perMessage.push({ messageIndex, text, hadSubThresholdSignal: false });
      return;
    }

    const scanned = text.length > remainingBudget ? text.slice(0, remainingBudget) : text;
    if (scanned.length < text.length) anyTruncated = true;
    remainingBudget -= scanned.length;

    const result = runStage1Heuristics(scanned, { sensitivity });
    if (result.truncatedScan) anyTruncated = true;
    for (const hit of result.ruleHits) allHits.push({ ...hit, messageIndex });
    if (VERDICT_SEVERITY_ORDER[result.verdict] > VERDICT_SEVERITY_ORDER[worstVerdict]) {
      worstVerdict = result.verdict;
    }
    // Original (unscanned/unbudgeted) text is kept for Stage 2, which applies its own,
    // separately-budgeted caps below - Stage 1's per-message cap is not Stage 2's.
    perMessage.push({ messageIndex, text, hadSubThresholdSignal: scoreHits(result.ruleHits).score >= 1 });
  });

  if (anyTruncated && sensitivity === "strict" && worstVerdict === "allow") {
    worstVerdict = "flag";
  }

  const stage1LatencyMs = performance.now() - stage1Start;

  if (worstVerdict !== "allow" || !stage2 || perMessage.length === 0) {
    return {
      verdict: worstVerdict,
      resolvedAtStage: 1,
      ruleHits: allHits,
      truncatedScan: anyTruncated,
      stage2Ran: false,
      stage2TruncatedScan: false,
      stage1LatencyMs,
    };
  }

  const stage2Start = performance.now();
  // ---- Stage 2: every message Stage 1 allowed, one combined batch across the request ----
  let stage2Budget = STAGE2_MAX_SCAN_CHARS_TOTAL;
  let stage2AnyTruncated = false;
  const chunkOwners: number[] = []; // messageIndex per chunk, aligned with allChunkTexts
  const allChunkTexts: string[] = [];

  for (const m of perMessage) {
    if (stage2Budget <= 0) {
      stage2AnyTruncated = true;
      continue;
    }
    const perMsgCap = Math.min(STAGE2_MAX_SCAN_CHARS_PER_MESSAGE, stage2Budget);
    const truncatedHere = m.text.length > perMsgCap;
    const scanned = truncatedHere ? m.text.slice(0, perMsgCap) : m.text;
    if (truncatedHere) stage2AnyTruncated = true;
    stage2Budget -= scanned.length;

    for (const chunk of stage2.embedder.chunkMessage(scanned)) {
      chunkOwners.push(m.messageIndex);
      allChunkTexts.push(chunk.text);
    }
  }

  const vectors = allChunkTexts.length > 0 ? await stage2.embedder.embedBatch(allChunkTexts) : [];

  const perMessageBest = new Map<number, { sim: number; refId: string | null }>();
  chunkOwners.forEach((messageIndex, i) => {
    const match = bestMatch(vectors[i], stage2.index.vectors);
    const sim = match?.similarity ?? 0;
    const refId = match?.refId ?? null;
    const cur = perMessageBest.get(messageIndex);
    if (!cur || sim > cur.sim) perMessageBest.set(messageIndex, { sim, refId });
  });

  let stage2WorstVerdict: Verdict = "allow";
  let overallMaxSim = 0;
  let overallMaxRefId: string | undefined;
  for (const m of perMessage) {
    const best = perMessageBest.get(m.messageIndex) ?? { sim: 0, refId: null };
    if (best.sim > overallMaxSim) {
      overallMaxSim = best.sim;
      overallMaxRefId = best.refId ?? undefined;
    }
    const v = mapSimilarityToVerdict(best.sim, sensitivity, {
      stage1HadSubThresholdSignal: m.hadSubThresholdSignal,
      stage2TruncatedScan: stage2AnyTruncated,
    });
    if (VERDICT_SEVERITY_ORDER[v] > VERDICT_SEVERITY_ORDER[stage2WorstVerdict]) {
      stage2WorstVerdict = v;
    }
  }

  return {
    verdict: stage2WorstVerdict,
    resolvedAtStage: 2,
    ruleHits: allHits,
    truncatedScan: anyTruncated,
    stage2Ran: true,
    stage2TruncatedScan: stage2AnyTruncated,
    stage2MaxSimilarity: overallMaxSim,
    stage2MatchedRefId: overallMaxRefId,
    stage1LatencyMs,
    stage2LatencyMs: performance.now() - stage2Start,
  };
}
