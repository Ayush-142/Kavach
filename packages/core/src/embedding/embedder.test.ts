import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { MODEL_ID, MODEL_REVISION, weightsFilePath } from "./embedder.js";

/**
 * Phase 7 deployment regression: weightsFilePath() must include the pinned revision
 * segment, matching transformers.js's own cache-key layout for a non-"main" revision
 * (verified against dist/transformers.js and the on-disk cache directory - see the
 * function's own doc comment). A prior version omitted the revision segment and only
 * passed locally because of a stale leftover file at the wrong (revision-less) path -
 * this pins the path shape directly so that can't regress silently again.
 */
test("weightsFilePath includes the pinned MODEL_REVISION segment", () => {
  const got = weightsFilePath("/cache", MODEL_ID, MODEL_REVISION);
  const expected = path.join("/cache", MODEL_ID, MODEL_REVISION, "onnx", "model_quantized.onnx");
  assert.equal(got, expected);
});

test("weightsFilePath does not collapse to the old revision-less flat path", () => {
  const got = weightsFilePath("/cache", MODEL_ID, MODEL_REVISION);
  const oldFlatPath = path.join("/cache", MODEL_ID, "onnx", "model_quantized.onnx");
  assert.notEqual(got, oldFlatPath);
});
