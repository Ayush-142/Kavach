import { MongoClient, type Collection } from "mongodb";
import { ENV } from "./env.js";

export interface KeyDocument {
  apiKeyHash: string;
  sensitivity: "strict" | "balanced" | "permissive";
  availabilityMode: "fail_open" | "fail_closed";
  outputScanning: boolean;
  upstreamBaseUrl: string;
  /**
   * R1: names an environment variable holding the upstream credential (e.g.
   * "OPENAI_API_KEY") - never the credential itself. Resolved from process.env at
   * request time. The live secret never touches Mongo.
   */
  upstreamKeyRef: string;
  /**
   * Phase 2 (plan P5): when false, the cascade is skipped entirely and the request
   * follows the exact Phase 1 passthrough code path. Default true when the field is
   * absent (existing Phase-1-seeded keys keep detection on) - see resolveDetectionEnabled
   * in cascade.ts. Exists so the Phase 1 "overhead of nothing" baseline stays
   * independently re-measurable with a real key rather than becoming an unreproducible
   * historical number (KAVACH_ARCHITECTURE.md §9 Phase 2 acceptance criteria).
   */
  detectionEnabled?: boolean;
}

export type Verdict = "allow" | "flag" | "block";
export type ResolvedStage = 1 | 2 | 3 | "output" | "none";

export interface RequestLogDocument {
  id: string;
  keyId: string;
  tsIn: Date;
  tsOut: Date;
  verdict: Verdict;
  resolvedAtStage: ResolvedStage;
  signals: Record<string, unknown>;
  latencyMs: {
    stage1?: number;
    stage2?: number;
    stage3?: number;
    upstream?: number;
    output?: number;
    total: number;
  };
  redactedPreview: {
    request: string;
    response: string;
  };
}

let client: MongoClient | undefined;

export function getMongoClient(): MongoClient {
  if (!client) {
    client = new MongoClient(ENV.MONGO_URI);
  }
  return client;
}

export function keysCollection(): Collection<KeyDocument> {
  return getMongoClient().db(ENV.MONGO_DB).collection<KeyDocument>("keys");
}

export function requestsCollection(): Collection<RequestLogDocument> {
  return getMongoClient().db(ENV.MONGO_DB).collection<RequestLogDocument>("requests");
}

const HEALTH_CHECK_TIMEOUT_MS = 2000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("mongo health check timed out")), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** /health must never hang - bounded to HEALTH_CHECK_TIMEOUT_MS regardless of driver defaults. */
export async function pingMongo(): Promise<boolean> {
  try {
    await withTimeout(getMongoClient().db(ENV.MONGO_DB).command({ ping: 1 }), HEALTH_CHECK_TIMEOUT_MS);
    return true;
  } catch {
    return false;
  }
}
