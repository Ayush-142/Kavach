import assert from "node:assert/strict";
import { test } from "node:test";
import type { Embedder, Stage2Index } from "@kavach/core";
import { buildServer } from "../src/server.js";
import type { Stage2Runtime } from "../src/cascade.js";
import type { OutputScanRuntime } from "../src/outputScanRuntime.js";

/**
 * Phase 7 restart-window fix: buildServer() exposes mutable stage2Box/outputScanBox so
 * main() can call app.listen() before the ~55-60s Stage 2 load completes, then swap the
 * loaded runtime in once it's ready. The route handler and /health both read the box's
 * *current* value at request time - asserted here directly on the box (no HTTP round
 * trip, no Mongo/Redis touch needed) to keep this test a pure unit check of the
 * mutability contract itself.
 */
test("stage2Box/outputScanBox reflect mutations made after buildServer()", () => {
  const app = buildServer(); // both null initially, same as a fresh warmup window
  assert.equal(app.stage2Box.current, null);
  assert.equal(app.outputScanBox.current, null);

  // Simulate the background warmup completing - main() does exactly this assignment.
  const fakeEmbedder = {} as Embedder;
  const stage2: Stage2Runtime = {
    embedder: fakeEmbedder,
    index: { metadata: {}, vectors: [] } as unknown as Stage2Index,
  };
  const outputScan: OutputScanRuntime = { embedder: fakeEmbedder };
  app.stage2Box.current = stage2;
  app.outputScanBox.current = outputScan;

  assert.equal(app.stage2Box.current, stage2);
  assert.equal(app.outputScanBox.current, outputScan);
});
