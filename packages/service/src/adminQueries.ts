import { keysCollection, requestsCollection, type KeyDocument, type Verdict } from "./mongo.js";
import { invalidateKeyConfig } from "./config.js";

export type StatsWindow = "1h" | "24h" | "7d" | "30d" | "all";

const WINDOW_MS: Record<Exclude<StatsWindow, "all">, number> = {
  "1h": 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

function windowSince(window: StatsWindow): Date | undefined {
  if (window === "all") return undefined;
  return new Date(Date.now() - WINDOW_MS[window]);
}

export async function listKeys(): Promise<KeyDocument[]> {
  return keysCollection().find({}, { projection: { _id: 0 } }).toArray();
}

export async function getKeyByHash(apiKeyHash: string): Promise<KeyDocument | null> {
  return keysCollection().findOne({ apiKeyHash }, { projection: { _id: 0 } });
}

export interface KeyPatch {
  sensitivity?: "strict" | "balanced" | "permissive";
  availabilityMode?: "fail_open" | "fail_closed";
  outputScanning?: boolean;
  label?: string;
}

/** Returns the updated document, or null if no key matches apiKeyHash. */
export async function patchKeyConfig(apiKeyHash: string, patch: KeyPatch): Promise<KeyDocument | null> {
  const result = await keysCollection().updateOne({ apiKeyHash }, { $set: patch });
  if (result.matchedCount === 0) return null;
  // Phase 6: the entire point of this route - an edit takes effect on the next request
  // instead of waiting out CONFIG_CACHE_TTL_MS (KAVACH_ARCHITECTURE.md §7).
  invalidateKeyConfig(apiKeyHash);
  return getKeyByHash(apiKeyHash);
}

export interface StatsResult {
  keyId: string;
  window: StatsWindow;
  totalRequests: number;
  verdictMix: Record<string, number>;
  stageBreakdown: Record<string, number>;
  latencyMs: { p50: number | null; p95: number | null; approximate: true } | null;
  usage: {
    requestsWithUsage: number;
    totalTokens: number;
    estimatedCostUsd: number | null;
  };
}

interface FacetGroupRow {
  _id: string | number;
  count: number;
}
interface FacetLatencyRow {
  _id: null;
  percentiles: (number | null)[];
}
interface FacetUsageRow {
  _id: null;
  totalTokens: number;
  totalCost: number;
  requestsWithUsage: number;
  totalRequests: number;
}
interface FacetResult {
  verdictMix: FacetGroupRow[];
  stageBreakdown: FacetGroupRow[];
  latency: FacetLatencyRow[];
  usage: FacetUsageRow[];
}

export async function getKeyStats(keyId: string, window: StatsWindow): Promise<StatsResult> {
  const since = windowSince(window);
  const match: Record<string, unknown> = { keyId };
  if (since) match.tsIn = { $gte: since };

  const [facet] = await requestsCollection()
    .aggregate<FacetResult>([
      { $match: match },
      {
        $facet: {
          verdictMix: [{ $group: { _id: "$verdict", count: { $sum: 1 } } }],
          stageBreakdown: [{ $group: { _id: "$resolvedAtStage", count: { $sum: 1 } } }],
          // Mongo 7.0+ $percentile accumulator (t-digest "approximate" method - not
          // exact, hence the response's own approximate:true label below).
          latency: [
            {
              $group: {
                _id: null,
                percentiles: { $percentile: { input: "$latencyMs.total", p: [0.5, 0.95], method: "approximate" } },
              },
            },
          ],
          usage: [
            {
              $group: {
                _id: null,
                totalTokens: { $sum: { $ifNull: ["$usage.totalTokens", 0] } },
                totalCost: { $sum: { $ifNull: ["$estimatedCostUsd", 0] } },
                requestsWithUsage: { $sum: { $cond: [{ $ifNull: ["$usage.totalTokens", false] }, 1, 0] } },
                totalRequests: { $sum: 1 },
              },
            },
          ],
        },
      },
    ])
    .toArray();

  const verdictMix: Record<string, number> = {};
  for (const row of facet?.verdictMix ?? []) verdictMix[String(row._id)] = row.count;

  const stageBreakdown: Record<string, number> = {};
  for (const row of facet?.stageBreakdown ?? []) stageBreakdown[String(row._id)] = row.count;

  const latencyRow = facet?.latency?.[0];
  const latencyMs = latencyRow
    ? { p50: latencyRow.percentiles?.[0] ?? null, p95: latencyRow.percentiles?.[1] ?? null, approximate: true as const }
    : null;

  const usageRow = facet?.usage?.[0];
  const totalRequests = usageRow?.totalRequests ?? 0;

  return {
    keyId,
    window,
    totalRequests,
    verdictMix,
    stageBreakdown,
    latencyMs,
    usage: {
      requestsWithUsage: usageRow?.requestsWithUsage ?? 0,
      totalTokens: usageRow?.totalTokens ?? 0,
      // Absent (never 0) when nothing in the window had a computable cost - "not
      // available", not a fabricated zero.
      estimatedCostUsd: usageRow && usageRow.requestsWithUsage > 0 ? usageRow.totalCost : null,
    },
  };
}

export interface ReviewQueueItem {
  id: string;
  keyId: string;
  tsIn: Date;
  verdict: Verdict;
  resolvedAtStage: unknown;
  signals: Record<string, unknown>;
  redactedPreview: { request: string; response: string };
  latencyMs: Record<string, number | undefined>;
}

export interface ReviewQueuePage {
  items: ReviewQueueItem[];
  nextCursor: string | null;
}

/**
 * Keyset pagination on tsIn desc. cursor is the ISO tsIn of the last item on the
 * previous page - simple, not perfectly tie-proof for two requests logged at the exact
 * same millisecond, an acceptable simplification at this project's traffic volume.
 */
export async function listReviewQueue(opts: {
  keyId?: string;
  verdict?: Verdict;
  limit: number;
  cursor?: string;
}): Promise<ReviewQueuePage> {
  const match: Record<string, unknown> = { verdict: opts.verdict ?? "flag" };
  if (opts.keyId) match.keyId = opts.keyId;
  if (opts.cursor) match.tsIn = { $lt: new Date(opts.cursor) };

  const docs = await requestsCollection()
    .find(match, { projection: { _id: 0 } })
    .sort({ tsIn: -1 })
    .limit(opts.limit)
    .toArray();

  const last = docs[docs.length - 1];
  return {
    items: docs,
    nextCursor: docs.length === opts.limit && last ? last.tsIn.toISOString() : null,
  };
}

export async function listRecentTraffic(limit: number): Promise<ReviewQueueItem[]> {
  return requestsCollection()
    .find({}, { projection: { _id: 0 } })
    .sort({ tsIn: -1 })
    .limit(limit)
    .toArray();
}
