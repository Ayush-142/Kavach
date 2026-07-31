import { readFileSync } from "node:fs";
import path from "node:path";
import { loadEmbedder, type Embedder, type Stage2Index } from "@kavach/core";
import type { Stage2Runtime } from "./cascade.js";
import { ENV } from "./env.js";

/**
 * Phase 3: the Stage 2 reference index lives at eval/data/stage2_index.json - built by
 * eval/harness/src/buildStage2Index.ts, train-only. Reaching from packages/service into
 * eval/data is a known, stated v1 gap (KAVACH_ARCHITECTURE.md §8): eval/data is
 * gitignored (data/SOURCES.md §7), so a real deployment needs the index file shipped as
 * part of the deployed artifact rather than assumed present at this path.
 *
 * Phase 7: fixed via STAGE2_INDEX_PATH (env.ts) - a deployment bind-mounts the built
 * index file wherever it lives on the host and points this at it explicitly. Falls back
 * to the repo-relative computed path (unchanged local-dev behavior) when unset.
 * Compiled location is dist/src/stage2Runtime.js - packages/service root is two levels
 * up (env.ts's own note), repo root is two more up from there.
 */
const DEFAULT_INDEX_PATH = path.resolve(import.meta.dirname, "..", "..", "..", "..", "eval", "data", "stage2_index.json");
const INDEX_PATH = ENV.STAGE2_INDEX_PATH ?? DEFAULT_INDEX_PATH;

let runtime: Promise<Stage2Runtime | null> | undefined;

/**
 * Eager-loads the embedder + index once at process startup, awaited in server.ts's
 * main() before app.listen() - cold load is ~55-60s (measured), which would otherwise
 * make the first real request pay that latency. Blocking listen() on this is also what
 * makes /health's "ready" state trustworthy: nothing can reach the server before this
 * has already settled one way or the other. Returns null (not a thrown error) if
 * loading fails, so the caller can apply §3.4 availability semantics (fail-open falls
 * back to Stage-1-only via cascade.ts's `stage2: null` path; fail-closed is server.ts's
 * job).
 */
export function loadStage2Runtime(embedderLoader: () => Promise<Embedder> = loadEmbedder): Promise<Stage2Runtime | null> {
  if (!runtime) runtime = buildRuntime(embedderLoader);
  return runtime;
}

/** Test-only: forces the next loadStage2Runtime() call to rebuild (mirrors
 * @kavach/core's resetEmbedderCacheForTests()). */
export function resetStage2RuntimeCacheForTests(): void {
  runtime = undefined;
}

async function buildRuntime(embedderLoader: () => Promise<Embedder>): Promise<Stage2Runtime | null> {
  try {
    const embedder = await embedderLoader();
    const index = JSON.parse(readFileSync(INDEX_PATH, "utf-8")) as Stage2Index;
    const runtimeWeightsSha256 = await embedder.weightsSha256();
    if (index.metadata.weightsSha256 !== runtimeWeightsSha256) {
      throw new Error(
        `Stage 2 index was built from a different model artifact than the one just loaded ` +
          `(index sha256=${index.metadata.weightsSha256}, runtime sha256=${runtimeWeightsSha256}). ` +
          `Similarity thresholds are only valid for the exact artifact they were tuned on (B2, Phase 3 review).`,
      );
    }
    return { embedder, index };
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("Stage 2 runtime failed to load - falling back per key availabilityMode:", err);
    return null;
  }
}
