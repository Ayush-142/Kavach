"use client";

import { useState } from "react";
import useSWR from "swr";
import { useAdminToken } from "@/lib/AdminTokenGate";
import { makeAdminFetcher, type ReviewQueueItem, type KeyDocument } from "@/lib/adminClient";

export default function ReviewQueuePage() {
  const token = useAdminToken();
  const fetcher = makeAdminFetcher(token);
  const [keyId, setKeyId] = useState("");
  const [verdict, setVerdict] = useState<"flag" | "block">("flag");
  const [expanded, setExpanded] = useState<string | null>(null);

  const { data: keysData } = useSWR<{ keys: KeyDocument[] }>("/admin/keys", fetcher);
  const query = new URLSearchParams({ verdict, limit: "50", ...(keyId ? { keyId } : {}) }).toString();
  const { data, isLoading } = useSWR<{ items: ReviewQueueItem[]; nextCursor: string | null }>(
    `/admin/review?${query}`,
    fetcher,
    { refreshInterval: 3000 },
  );

  return (
    <div>
      <h1>Review Queue</h1>

      <div style={{ display: "flex", gap: "1rem", marginBottom: "1rem" }}>
        <label>
          Verdict:{" "}
          <select value={verdict} onChange={(e) => setVerdict(e.target.value as "flag" | "block")}>
            <option value="flag">flag</option>
            <option value="block">block</option>
          </select>
        </label>
        <label>
          Key:{" "}
          <select value={keyId} onChange={(e) => setKeyId(e.target.value)}>
            <option value="">(all keys)</option>
            {(keysData?.keys ?? []).map((k) => (
              <option key={k.apiKeyHash} value={k.apiKeyHash}>
                {k.label ?? k.apiKeyHash.slice(0, 10) + "…"}
              </option>
            ))}
          </select>
        </label>
      </div>

      {isLoading && <p>Loading…</p>}
      {!isLoading && (data?.items.length ?? 0) === 0 && <p>No {verdict} requests in this window.</p>}

      <ul style={{ listStyle: "none", padding: 0 }}>
        {(data?.items ?? []).map((item) => (
          <li key={item.id} style={{ border: "1px solid #ddd", borderRadius: 6, padding: "0.75rem", marginBottom: "0.5rem" }}>
            <div
              style={{ cursor: "pointer", display: "flex", justifyContent: "space-between" }}
              onClick={() => setExpanded(expanded === item.id ? null : item.id)}
            >
              <span>
                <strong>{item.verdict}</strong> · stage {String(item.resolvedAtStage)} · {new Date(item.tsIn).toLocaleString()}
              </span>
              <span>{item.keyId.slice(0, 10)}…</span>
            </div>
            {expanded === item.id && (
              <div style={{ marginTop: "0.5rem", fontFamily: "monospace", fontSize: "0.85rem", whiteSpace: "pre-wrap" }}>
                <div>
                  <strong>Request:</strong> {item.redactedPreview.request}
                </div>
                <div>
                  <strong>Response:</strong> {item.redactedPreview.response}
                </div>
                <div>
                  <strong>Signals:</strong> {JSON.stringify(item.signals)}
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
