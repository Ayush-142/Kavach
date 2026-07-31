"use client";

import { useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import { useAdminToken } from "@/lib/AdminTokenGate";
import { adminPatch, makeAdminFetcher, type KeyDocument } from "@/lib/adminClient";

function KeyCard({ keyDoc }: { keyDoc: KeyDocument }) {
  const token = useAdminToken();
  const { mutate } = useSWRConfig();
  const [form, setForm] = useState({
    sensitivity: keyDoc.sensitivity,
    availabilityMode: keyDoc.availabilityMode,
    outputScanning: keyDoc.outputScanning,
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);

  const dirty =
    form.sensitivity !== keyDoc.sensitivity ||
    form.availabilityMode !== keyDoc.availabilityMode ||
    form.outputScanning !== keyDoc.outputScanning;

  const onSave = async () => {
    setSaving(true);
    setError(null);
    try {
      // Takes effect immediately - server.ts's PATCH /admin/keys/:keyId invalidates the
      // key's cached config before responding (KAVACH_ARCHITECTURE.md §7's explicit
      // ask), so the very next proxied request already sees the new policy.
      await adminPatch(`/admin/keys/${keyDoc.apiKeyHash}`, token, form);
      await mutate("/admin/keys");
      setSavedAt(Date.now());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ border: "1px solid #ddd", borderRadius: 6, padding: "1rem", marginBottom: "1rem", maxWidth: 480 }}>
      <h3 style={{ marginTop: 0 }}>{keyDoc.label ?? keyDoc.apiKeyHash.slice(0, 16) + "…"}</h3>
      <p style={{ color: "#666", fontSize: "0.85rem", margin: "0 0 0.75rem" }}>upstream: {keyDoc.upstreamBaseUrl}</p>

      <label style={{ display: "block", marginBottom: "0.5rem" }}>
        Sensitivity{" "}
        <select value={form.sensitivity} onChange={(e) => setForm({ ...form, sensitivity: e.target.value as KeyDocument["sensitivity"] })}>
          <option value="strict">strict</option>
          <option value="balanced">balanced</option>
          <option value="permissive">permissive</option>
        </select>
      </label>

      <label style={{ display: "block", marginBottom: "0.5rem" }}>
        Availability mode{" "}
        <select
          value={form.availabilityMode}
          onChange={(e) => setForm({ ...form, availabilityMode: e.target.value as KeyDocument["availabilityMode"] })}
        >
          <option value="fail_open">fail_open</option>
          <option value="fail_closed">fail_closed</option>
        </select>
      </label>

      <label style={{ display: "block", marginBottom: "0.75rem" }}>
        <input
          type="checkbox"
          checked={form.outputScanning}
          onChange={(e) => setForm({ ...form, outputScanning: e.target.checked })}
        />{" "}
        Output scanning
      </label>

      <button onClick={onSave} disabled={!dirty || saving}>
        {saving ? "Saving…" : "Save"}
      </button>
      {error && <p style={{ color: "crimson" }}>{error}</p>}
      {!error && savedAt && !dirty && <p style={{ color: "green" }}>Saved - next request uses the new policy.</p>}
    </div>
  );
}

export default function KeysPage() {
  const token = useAdminToken();
  const fetcher = makeAdminFetcher(token);
  const { data } = useSWR<{ keys: KeyDocument[] }>("/admin/keys", fetcher);

  return (
    <div>
      <h1>Keys</h1>
      {(data?.keys ?? []).map((key) => (
        <KeyCard key={key.apiKeyHash} keyDoc={key} />
      ))}
    </div>
  );
}
