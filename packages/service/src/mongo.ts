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
  /** Phase 6: human-readable name for the dashboard - apiKeyHash alone is poor UX for a
   * key list. Optional, backward-compatible with pre-Phase-6-seeded keys. */
  label?: string;
}

export type Verdict = "allow" | "flag" | "block";
export type ResolvedStage = 1 | 2 | 3 | "output" | "none";

export interface UsageInfo {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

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
  /** Phase 6: parsed from the upstream response's `usage` field when present (never
   * fabricated - absent when the upstream didn't include it, e.g. most streaming
   * responses without `stream_options.include_usage`). */
  usage?: UsageInfo;
  /** Phase 6: the key's upstream at request time - denormalized onto the doc (same
   * pattern as verdict/resolvedAtStage) so cost aggregation is a pure $sum, no $lookup. */
  upstreamBaseUrl?: string;
  /** Phase 6: usage.totalTokens * the configured $/1M rate for upstreamBaseUrl. Absent
   * (never 0) when usage or a configured rate is unavailable - an estimate, not billed
   * truth, computed under whatever rate table was configured at write time. */
  estimatedCostUsd?: number;
}

let client: MongoClient | undefined;

// Phase 7 fault injection (Scenario C, §1) found the driver's 30s default
// serverSelectionTimeoutMS on the critical resolveKeyConfig path (config.ts) - a
// never-cached key blocked for 30s before returning its clean kavach_unavailable 503.
// 5000ms is generous for a same-network compose Mongo and applies client-wide: it also
// speeds up the request-log fire-and-forget write failure (server.ts) from ~30s to ~5s
// before it's logged, and shortens how long the startup index-creation calls (also
// fire-and-forget, see main() in server.ts) retry before giving up - neither is on a
// path a caller waits on, so both stay non-fatal, just faster to surface in logs.
// pingMongo()'s own withTimeout(2000) already wins that race regardless (2000 < 5000),
// so /health's bound is unaffected.
const SERVER_SELECTION_TIMEOUT_MS = 5000;

// The driver options object takes precedence over a same-named query param in the
// connection string, not the other way round - so the two *.unavailable.test.ts files,
// which embed their own faster serverSelectionTimeoutMS=500 in MONGO_URI to keep the
// test suite quick, would otherwise be silently overridden to this slower production
// default. Only apply the default when the URI doesn't already specify one.
const URI_HAS_SERVER_SELECTION_TIMEOUT = /[?&]serverSelectionTimeoutMS=/i.test(ENV.MONGO_URI);

export function getMongoClient(): MongoClient {
  if (!client) {
    client = new MongoClient(
      ENV.MONGO_URI,
      URI_HAS_SERVER_SELECTION_TIMEOUT ? {} : { serverSelectionTimeoutMS: SERVER_SELECTION_TIMEOUT_MS },
    );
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

// Phase 6: flagged requests are the review queue's entire reason to exist, so they must
// survive past REQUEST_LOG_RETENTION_DAYS - a partial TTL index excludes them. Mongo's
// partialFilterExpression only supports equality/$eq/$exists/$gt(e)/$lt(e)/$type/$and/
// $or/$in - not $ne - so the predicate is expressed as the positive set of verdicts that
// ARE eligible for expiry, not "not flag".
const REQUEST_LOG_TTL_PARTIAL_FILTER = { verdict: { $in: ["allow", "block"] } } as const;

/**
 * Phase 7: `requests` stores full request/response bodies (redacted, but still real
 * text) with no retention bound - unbounded disk growth on a shared, disk-constrained
 * VM. A TTL index expires documents `REQUEST_LOG_RETENTION_DAYS` after `tsIn`;
 * MongoDB's background TTL monitor handles the actual deletion, not application code.
 *
 * Phase 6: the index is partial (see REQUEST_LOG_TTL_PARTIAL_FILTER above), which means
 * `createIndex` is no longer safely idempotent across a definition change the way a
 * plain TTL index is - Mongo throws IndexOptionsConflict (error 85) if the same key spec
 * already exists with different options (expireAfterSeconds OR partialFilterExpression).
 * So this drops and recreates the index whenever the existing definition doesn't match,
 * rather than relying on createIndex to update it in place.
 */
export async function ensureRequestLogTtlIndex(): Promise<void> {
  const expireAfterSeconds = ENV.REQUEST_LOG_RETENTION_DAYS * 24 * 60 * 60;
  const coll = requestsCollection();

  const indexes = await coll.indexes();
  const current = indexes.find((i) => i.key && Object.keys(i.key).length === 1 && i.key.tsIn === 1);

  const matches =
    current !== undefined &&
    current.expireAfterSeconds === expireAfterSeconds &&
    JSON.stringify(current.partialFilterExpression ?? null) === JSON.stringify(REQUEST_LOG_TTL_PARTIAL_FILTER);
  if (matches) return;

  // current.name is typed optional by the driver, but every index returned from a real
  // .indexes() call has one - dropIndex only accepts a name string, not a key spec.
  if (current?.name) await coll.dropIndex(current.name);
  await coll.createIndex({ tsIn: 1 }, { expireAfterSeconds, partialFilterExpression: REQUEST_LOG_TTL_PARTIAL_FILTER });
}

/**
 * Phase 6: review queue (`verdict:"flag"`, sorted by recency) and per-key stats
 * (`keyId` + `tsIn` range, then grouped/aggregated) are new query shapes that the
 * existing single-field `tsIn` TTL index doesn't serve well. Separate from the TTL
 * index deliberately - Mongo requires TTL indexes to be single-field, so these can't be
 * folded into it regardless.
 */
export async function ensureRequestIndexes(): Promise<void> {
  const coll = requestsCollection();
  await coll.createIndex({ verdict: 1, tsIn: -1 });
  await coll.createIndex({ keyId: 1, tsIn: -1 });
}

/**
 * Phase 6: `apiKeyHash` had no index at all before the admin API made it an
 * interactively-hit route parameter (GET/PATCH /admin/keys/:keyId) - closes a
 * pre-existing gap (full collection scan on every proxy request's cache-miss lookup,
 * and no guarantee against two key documents silently sharing a hash).
 */
export async function ensureKeysIndexes(): Promise<void> {
  await keysCollection().createIndex({ apiKeyHash: 1 }, { unique: true });
}
