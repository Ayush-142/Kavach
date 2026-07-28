import { performance } from "node:perf_hooks";
import type { Detector, Example, ScoredExample } from "./types.js";

/** Feeds every example through a detector config, timing each call. */
export async function runDetector(detector: Detector, examples: Example[]): Promise<ScoredExample[]> {
  const scored: ScoredExample[] = [];
  for (const example of examples) {
    const start = performance.now();
    const result = await detector(example.text, { example });
    const latencyMs = performance.now() - start;
    scored.push({ example, result, latencyMs });
  }
  return scored;
}
