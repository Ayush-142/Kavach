// Base URL of the Kavach gateway's public /demo/scan endpoint - same pattern as
// adminClient.ts's ADMIN_API_URL. Empty (baked in at Docker build time, see
// packages/web/Dockerfile) means same-origin ("/demo/scan"), correct once the static
// export and the service share a domain behind Caddy's path split
// (deploy/PHASE7_RUNBOOK.md §5). Local dev falls back to the service's default port.
export const DEMO_API_URL = process.env.NEXT_PUBLIC_DEMO_API_URL ?? "http://localhost:8787";

export const DEMO_TEXT_MAX_CHARS = 2000;

export interface DemoScanResult {
  verdict: "allow" | "flag" | "block";
  stage1Rules: string[];
  stage2MaxSimilarity: number | null;
  latencyMs: number;
}

export class DemoScanError extends Error {
  constructor(
    message: string,
    public readonly kind: "rate_limited" | "too_large" | "invalid" | "network" | "other",
  ) {
    super(message);
  }
}

export async function scanDemoText(text: string): Promise<DemoScanResult> {
  let res: Response;
  try {
    res = await fetch(`${DEMO_API_URL}/demo/scan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
  } catch {
    throw new DemoScanError("Couldn't reach the Kavach gateway. Check your connection and try again.", "network");
  }

  if (res.ok) {
    return (await res.json()) as DemoScanResult;
  }

  const body = await res.json().catch(() => ({}) as { error?: { message?: string } });
  const message = body?.error?.message;

  if (res.status === 429) {
    throw new DemoScanError(message ?? "Rate limit exceeded. Try again in a minute.", "rate_limited");
  }
  if (res.status === 413) {
    throw new DemoScanError(message ?? "Text is too long for the playground (2KB max).", "too_large");
  }
  if (res.status === 400) {
    throw new DemoScanError(message ?? "Invalid request.", "invalid");
  }
  throw new DemoScanError(message ?? `Request failed (HTTP ${res.status}).`, "other");
}
