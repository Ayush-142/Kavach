"use client";

import useSWR from "swr";
import { useAdminToken } from "@/lib/AdminTokenGate";
import { makeAdminFetcher, type KeyDocument, type StatsResult, type ReviewQueueItem } from "@/lib/adminClient";

// Polling, not SSE/WebSocket - see KAVACH_ARCHITECTURE.md §9 Phase 6 plan: no pub/sub
// infra exists to build on (Redis today only answers a health-check ping), and the
// acceptance criterion asks for "near-real-time," not "real-time."
const POLL_MS = 3000;

export default function OverviewPage() {
  const token = useAdminToken();
  const fetcher = makeAdminFetcher(token);

  const { data: overview } = useSWR<{ keys: KeyDocument[]; stats: StatsResult[] }>("/admin/overview", fetcher, {
    refreshInterval: POLL_MS,
  });
  const { data: traffic } = useSWR<{ items: ReviewQueueItem[] }>("/admin/traffic/recent?limit=25", fetcher, {
    refreshInterval: POLL_MS,
  });

  return (
    <div>
      <h1>Overview</h1>

      <section style={{ marginBottom: "2rem" }}>
        <h2 style={{ fontSize: "1rem" }}>Keys (last 24h)</h2>
        <table cellPadding={6} style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead>
            <tr style={{ textAlign: "left", borderBottom: "1px solid #ddd" }}>
              <th>Label</th>
              <th>Sensitivity</th>
              <th>Requests</th>
              <th>Verdict mix</th>
              <th>Stage breakdown</th>
              <th>p50 / p95 (ms)</th>
              <th>Tokens / Est. cost</th>
            </tr>
          </thead>
          <tbody>
            {(overview?.keys ?? []).map((key) => {
              const stats = overview?.stats.find((s) => s.keyId === key.apiKeyHash);
              return (
                <tr key={key.apiKeyHash} style={{ borderBottom: "1px solid #eee" }}>
                  <td>{key.label ?? key.apiKeyHash.slice(0, 10) + "…"}</td>
                  <td>{key.sensitivity}</td>
                  <td>{stats?.totalRequests ?? "-"}</td>
                  <td>{stats ? Object.entries(stats.verdictMix).map(([v, c]) => `${v}:${c}`).join(" ") : "-"}</td>
                  <td>{stats ? Object.entries(stats.stageBreakdown).map(([s, c]) => `${s}:${c}`).join(" ") : "-"}</td>
                  <td>
                    {stats?.latencyMs ? `${stats.latencyMs.p50?.toFixed(0)} / ${stats.latencyMs.p95?.toFixed(0)} (approx.)` : "-"}
                  </td>
                  <td>
                    {stats?.usage.totalTokens ?? 0} /{" "}
                    {stats?.usage.estimatedCostUsd != null ? `$${stats.usage.estimatedCostUsd.toFixed(4)}` : "n/a"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      <section>
        <h2 style={{ fontSize: "1rem" }}>Recent traffic (all keys, live)</h2>
        <table cellPadding={6} style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead>
            <tr style={{ textAlign: "left", borderBottom: "1px solid #ddd" }}>
              <th>Time</th>
              <th>Key</th>
              <th>Verdict</th>
              <th>Stage</th>
              <th>Preview</th>
            </tr>
          </thead>
          <tbody>
            {(traffic?.items ?? []).map((item) => (
              <tr key={item.id} style={{ borderBottom: "1px solid #eee" }}>
                <td>{new Date(item.tsIn).toLocaleTimeString()}</td>
                <td>{item.keyId.slice(0, 10)}…</td>
                <td>{item.verdict}</td>
                <td>{String(item.resolvedAtStage)}</td>
                <td style={{ maxWidth: 420, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {item.redactedPreview.request}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
