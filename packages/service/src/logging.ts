import { randomUUID } from "node:crypto";
import { redactPreview } from "@kavach/core";
import { requestsCollection, type RequestLogDocument } from "./mongo.js";

export interface LogRequestInput {
  keyId: string;
  tsIn: Date;
  tsOut: Date;
  upstreamLatencyMs: number;
  totalLatencyMs: number;
  requestBodyText: string;
  responseBodyText: string;
}

/**
 * Phase 1 has no cascade: verdict is always "allow", resolvedAtStage always "none",
 * signals always {} - these fields exist now (per KAVACH_ARCHITECTURE.md §7) so no
 * schema migration is needed once Phases 2-5 populate them for real.
 */
export async function logRequest(input: LogRequestInput): Promise<RequestLogDocument> {
  const doc: RequestLogDocument = {
    id: randomUUID(),
    keyId: input.keyId,
    tsIn: input.tsIn,
    tsOut: input.tsOut,
    verdict: "allow",
    resolvedAtStage: "none",
    signals: {},
    latencyMs: {
      upstream: input.upstreamLatencyMs,
      total: input.totalLatencyMs,
    },
    redactedPreview: {
      request: redactPreview(input.requestBodyText),
      response: redactPreview(input.responseBodyText),
    },
  };
  await requestsCollection().insertOne(doc);
  return doc;
}
