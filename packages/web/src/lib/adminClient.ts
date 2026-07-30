// Base URL of the Kavach gateway's admin API - the Next.js dev server (localhost:3000)
// talks to it cross-origin, hence server.ts's ADMIN_UI_ORIGIN CORS allowlist.
export const ADMIN_API_URL = process.env.NEXT_PUBLIC_ADMIN_API_URL ?? "http://localhost:8787";

export const ADMIN_TOKEN_STORAGE_KEY = "kavach_admin_token";

export class AdminApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * SWR fetcher, closed over the admin token so every hook call site doesn't have to pass
 * it explicitly. Single-operator local tool (see packages/web/package.json) - the token
 * lives in sessionStorage, not hidden behind a server-side proxy route, since the only
 * person loading this page already knows it.
 */
export function makeAdminFetcher(token: string) {
  return async function adminFetcher<T>(path: string): Promise<T> {
    const res = await fetch(`${ADMIN_API_URL}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new AdminApiError(res.status, body?.error?.message ?? `admin API request failed (${res.status})`);
    }
    return res.json() as Promise<T>;
  };
}

export async function adminPatch<T>(path: string, token: string, body: unknown): Promise<T> {
  const res = await fetch(`${ADMIN_API_URL}${path}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new AdminApiError(res.status, data?.error?.message ?? `admin API request failed (${res.status})`);
  }
  return data as T;
}

export interface KeyDocument {
  apiKeyHash: string;
  sensitivity: "strict" | "balanced" | "permissive";
  availabilityMode: "fail_open" | "fail_closed";
  outputScanning: boolean;
  upstreamBaseUrl: string;
  upstreamKeyRef: string;
  detectionEnabled?: boolean;
  label?: string;
}

export interface StatsResult {
  keyId: string;
  window: string;
  totalRequests: number;
  verdictMix: Record<string, number>;
  stageBreakdown: Record<string, number>;
  latencyMs: { p50: number | null; p95: number | null; approximate: true } | null;
  usage: { requestsWithUsage: number; totalTokens: number; estimatedCostUsd: number | null };
}

export interface ReviewQueueItem {
  id: string;
  keyId: string;
  tsIn: string;
  verdict: "allow" | "flag" | "block";
  resolvedAtStage: number | "output" | "none";
  signals: Record<string, unknown>;
  redactedPreview: { request: string; response: string };
  latencyMs: Record<string, number | undefined>;
  usage?: { totalTokens?: number } | null;
  estimatedCostUsd?: number | null;
}
