import { loadEmbedder, type Embedder } from "@kavach/core";

/**
 * Phase 5: output scanning's runtime dependency, deliberately narrower than Stage 2's.
 * It needs `loadEmbedder()` to succeed (the same in-process singleton Stage 2 uses -
 * `loadEmbedder()` is itself memoized, so this costs nothing extra when Stage 2 already
 * loaded it) but does NOT depend on Stage 2's reference index or its weights-hash check
 * at all - output scanning compares a response against *that request's own* system
 * prompt, not against a shared corpus-derived index. This is a precise, deliberate
 * decoupling: output scanning can be available even if Stage 2's index specifically
 * fails its hash check, and vice versa. Coupling them (e.g. depending on
 * loadStage2Runtime()) would be a real, easy-to-miss bug - this file exists specifically
 * so that mistake isn't made by accident.
 */
export interface OutputScanRuntime {
  embedder: Embedder;
}

let runtime: Promise<OutputScanRuntime | null> | undefined;

export function loadOutputScanRuntime(embedderLoader: () => Promise<Embedder> = loadEmbedder): Promise<OutputScanRuntime | null> {
  if (!runtime) runtime = buildRuntime(embedderLoader);
  return runtime;
}

/** Test-only: forces the next loadOutputScanRuntime() call to rebuild (mirrors
 * @kavach/core's resetEmbedderCacheForTests()). */
export function resetOutputScanRuntimeCacheForTests(): void {
  runtime = undefined;
}

async function buildRuntime(embedderLoader: () => Promise<Embedder>): Promise<OutputScanRuntime | null> {
  try {
    const embedder = await embedderLoader();
    return { embedder };
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("Output scan runtime failed to load - falling back per key availabilityMode:", err);
    return null;
  }
}
