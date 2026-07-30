import type { Detector } from "../types.js";

/**
 * Stage 3 in isolation (harness adapter, Phase 4 plan §4): an HTTP client hitting the
 * real, locally-running sidecar (`packages/classifier`) - the harness measures against
 * the exact served path, no separate in-process Python eval script, so there's no
 * train/serve skew (same discipline Stage 2's embedder module gets by being imported
 * identically in both the harness and the live service).
 *
 * `SIDECAR_URL` must point at a running `uvicorn main:app` instance
 * (`packages/classifier`) - start it before running `--detector=classifierBaseline`.
 */
const SIDECAR_URL = process.env.STAGE3_SIDECAR_URL ?? "http://127.0.0.1:8799";

/** Default threshold for the standalone/unrestricted per-source measurement - NOT the
 * C3-calibrated cascade threshold (that's a separate val-selected scan against the
 * cascade's aggregate FPR ceiling, done in measureStage3Baseline.ts). 0.5 here is just
 * "does the raw classifier discriminate at all," matching the model's own SAFE/
 * INJECTION argmax label. */
const DEFAULT_THRESHOLD = 0.5;

export function makeStage3Detector(threshold = DEFAULT_THRESHOLD): Detector {
  return async (text: string) => {
    const res = await fetch(`${SIDECAR_URL}/classify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ texts: [text] }),
    });
    if (!res.ok) {
      throw new Error(`stage3 sidecar returned ${res.status}: ${await res.text()}`);
    }
    const body = (await res.json()) as { results: { label: string; injectionProbability: number }[] };
    const { injectionProbability } = body.results[0];
    const verdict = injectionProbability >= threshold ? "block" : "allow";

    return {
      verdict,
      resolvedAtStage: 3 as const,
      signals: { injectionProbability },
    };
  };
}

export const classifierBaseline = makeStage3Detector();
