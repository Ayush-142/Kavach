import assert from "node:assert/strict";
import { test } from "node:test";
import type { Embedder } from "@kavach/core";

// Phase 7 deployment finding: a fresh container hit `stage2:false, outputScan:true`
// simultaneously and that looked like a contradiction at first (server.ts's own
// comments call outputScanRuntime "the same in-process singleton Stage 2 uses"). It
// isn't a bug - outputScanRuntime.ts documents the decoupling deliberately: both
// runtimes independently call loadEmbedder(), but only stage2Runtime additionally
// depends on the reference index + weights-hash check. So the real invariant is two
// separate claims, pinned as two separate tests below:
//   1. embedder itself unavailable -> BOTH report unavailable (shared dependency).
//   2. embedder available but Stage2's index/hash check specifically fails -> stage2
//      unavailable, outputScan still available (intentional decoupling, not a leak).
// Set before the dynamic imports below - ESM static imports are hoisted and evaluate
// before same-file top-level code regardless of source order (same reasoning as
// outputScan.streaming.test.ts), so a plain top-of-file assignment followed by a
// *static* import would run too late for stage2Runtime.ts's module-level INDEX_PATH
// computation to see it.
process.env.STAGE2_INDEX_PATH = "/nonexistent/kavach-test-stage2-index.json";
const { loadStage2Runtime, resetStage2RuntimeCacheForTests } = await import("../src/stage2Runtime.js");
const { loadOutputScanRuntime, resetOutputScanRuntimeCacheForTests } = await import("../src/outputScanRuntime.js");

function fakeEmbedder(overrides: Partial<Embedder> = {}): Embedder {
  return {
    modelId: "test-model",
    modelRevision: "test-revision",
    quantization: "q8",
    packageVersion: "test@0.0.0",
    dim: 4,
    chunkMessage: () => [],
    embedBatch: async () => [],
    weightsSha256: async () => "deadbeef",
    ...overrides,
  };
}

test("embedder unavailable: both stage2 and output-scan runtimes report unavailable", async () => {
  resetStage2RuntimeCacheForTests();
  resetOutputScanRuntimeCacheForTests();
  const failingLoader = async (): Promise<Embedder> => {
    throw new Error("embedder unavailable (simulated)");
  };

  const stage2 = await loadStage2Runtime(failingLoader);
  const outputScan = await loadOutputScanRuntime(failingLoader);

  assert.equal(stage2, null);
  assert.equal(outputScan, null);
});

test("embedder available but Stage2 index missing: stage2 unavailable, output-scan still available", async () => {
  resetStage2RuntimeCacheForTests();
  resetOutputScanRuntimeCacheForTests();
  const workingLoader = async (): Promise<Embedder> => fakeEmbedder();

  // STAGE2_INDEX_PATH (set above) points at a file that doesn't exist, so
  // readFileSync throws inside stage2Runtime's buildRuntime() even though the
  // embedder itself loads fine via workingLoader.
  const stage2 = await loadStage2Runtime(workingLoader);
  const outputScan = await loadOutputScanRuntime(workingLoader);

  assert.equal(stage2, null);
  assert.notEqual(outputScan, null);
});
