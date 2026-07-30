import { randomUUID } from "node:crypto";
import { redactPreview } from "@kavach/core";
import { requestsCollection, type RequestLogDocument, type ResolvedStage, type Verdict, type UsageInfo } from "./mongo.js";
import { estimateCostUsd } from "./cost.js";
import { ENV } from "./env.js";

export interface LogRequestInput {
  keyId: string;
  tsIn: Date;
  tsOut: Date;
  upstreamLatencyMs: number;
  totalLatencyMs: number;
  requestBodyText: string;
  responseBodyText: string;
  /**
   * Phase 2: real cascade outcome. Defaults preserve Phase 1's exact passthrough
   * behavior ("allow"/"none"/{}) for call sites that don't pass these - e.g. a key with
   * detection disabled, or the upstream-failure path where the cascade never ran -
   * so no schema migration was needed when this stopped being hardcoded.
   */
  verdict?: Verdict;
  resolvedAtStage?: ResolvedStage;
  signals?: Record<string, unknown>;
  stage1LatencyMs?: number;
  /** Phase 3: undefined when Stage 2 never ran (Stage 1 already resolved the request,
   * or Stage 2 was unavailable) - same "absent, not zero" convention stage1LatencyMs
   * already established. */
  stage2LatencyMs?: number;
  /** Phase 5: undefined when output scanning is off for this key, or the request was
   * already blocked before a response existed to scan - same "absent, not zero"
   * convention as the other per-stage latencies. */
  outputLatencyMs?: number;
  /** Phase 6: undefined when the upstream response didn't include usage (e.g. most
   * streaming responses), or the request never reached a response to parse (block /
   * upstream-failure paths). */
  usage?: UsageInfo;
  /** Phase 6: the key's configured upstream at request time - always passed when
   * available, independent of whether usage was captured, so the doc is queryable by
   * upstream even for requests that never produced usage. */
  upstreamBaseUrl?: string;
}

export async function logRequest(input: LogRequestInput): Promise<RequestLogDocument> {
  const doc: RequestLogDocument = {
    id: randomUUID(),
    keyId: input.keyId,
    tsIn: input.tsIn,
    tsOut: input.tsOut,
    verdict: input.verdict ?? "allow",
    resolvedAtStage: input.resolvedAtStage ?? "none",
    signals: input.signals ?? {},
    latencyMs: {
      stage1: input.stage1LatencyMs,
      stage2: input.stage2LatencyMs,
      output: input.outputLatencyMs,
      upstream: input.upstreamLatencyMs,
      total: input.totalLatencyMs,
    },
    redactedPreview: {
      request: redactPreview(input.requestBodyText),
      response: redactPreview(input.responseBodyText),
    },
    usage: input.usage,
    upstreamBaseUrl: input.upstreamBaseUrl,
    estimatedCostUsd: estimateCostUsd(input.usage?.totalTokens, input.upstreamBaseUrl, ENV.UPSTREAM_COST_PER_1M_TOKENS_USD),
  };
  await requestsCollection().insertOne(doc);
  return doc;
}
