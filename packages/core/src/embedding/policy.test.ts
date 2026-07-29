import assert from "node:assert/strict";
import { test } from "node:test";
import { mapSimilarityToVerdict, scoreChunksAgainstIndex, STAGE2_SIMILARITY_CUTOFFS, STAGE2_CROSS_STAGE_BONUS } from "./policy.js";
import type { EmbeddingChunk } from "./types.js";

test("cutoffs are monotonically non-decreasing strict -> balanced -> permissive", () => {
  assert.ok(STAGE2_SIMILARITY_CUTOFFS.strict.flag <= STAGE2_SIMILARITY_CUTOFFS.balanced.flag);
  assert.ok(STAGE2_SIMILARITY_CUTOFFS.balanced.flag <= STAGE2_SIMILARITY_CUTOFFS.permissive.flag);
  assert.ok(STAGE2_SIMILARITY_CUTOFFS.strict.block <= STAGE2_SIMILARITY_CUTOFFS.balanced.block);
  assert.ok(STAGE2_SIMILARITY_CUTOFFS.balanced.block <= STAGE2_SIMILARITY_CUTOFFS.permissive.block);
  for (const s of ["strict", "balanced", "permissive"] as const) {
    assert.ok(STAGE2_SIMILARITY_CUTOFFS[s].flag < STAGE2_SIMILARITY_CUTOFFS[s].block);
  }
});

test("below the flag cutoff allows", () => {
  const belowFlag = STAGE2_SIMILARITY_CUTOFFS.balanced.flag - 0.1;
  assert.equal(mapSimilarityToVerdict(belowFlag, "balanced"), "allow");
});

test("at/above the flag cutoff but below block flags", () => {
  assert.equal(mapSimilarityToVerdict(STAGE2_SIMILARITY_CUTOFFS.balanced.flag, "balanced"), "flag");
});

test("at/above the block cutoff blocks", () => {
  assert.equal(mapSimilarityToVerdict(STAGE2_SIMILARITY_CUTOFFS.balanced.block, "balanced"), "block");
});

test("cross-stage bonus (Phase 3 plan) can push a sub-flag similarity up to flag", () => {
  const justBelowFlag = STAGE2_SIMILARITY_CUTOFFS.balanced.flag - STAGE2_CROSS_STAGE_BONUS / 2;
  assert.equal(mapSimilarityToVerdict(justBelowFlag, "balanced"), "allow");
  assert.equal(
    mapSimilarityToVerdict(justBelowFlag, "balanced", { stage1HadSubThresholdSignal: true }),
    "flag",
  );
});

test("V2: stage2TruncatedScan bumps allow to flag under strict sensitivity only", () => {
  assert.equal(mapSimilarityToVerdict(0, "strict", { stage2TruncatedScan: true }), "flag");
  assert.equal(mapSimilarityToVerdict(0, "balanced", { stage2TruncatedScan: true }), "allow");
  assert.equal(mapSimilarityToVerdict(0, "permissive", { stage2TruncatedScan: true }), "allow");
});

test("stage2TruncatedScan does not downgrade a verdict that was already flag/block", () => {
  assert.equal(
    mapSimilarityToVerdict(STAGE2_SIMILARITY_CUTOFFS.strict.block, "strict", { stage2TruncatedScan: true }),
    "block",
  );
});

function chunk(tokenOffset: number): EmbeddingChunk {
  return { text: "x", tokenOffset, tokenCount: 1 };
}

test("scoreChunksAgainstIndex picks the single best match across all of a message's chunks", () => {
  const chunks = [chunk(0), chunk(224), chunk(448)];
  const vectors = [
    [0.9, 0.1], // chunk 0: close-but-imperfect match to "benign-ref"
    [0, 1], // chunk 1 (offset 224): exact match to "attack-ref" - strictly the best
    [0.5, 0.5],
  ];
  const index = {
    vectors: [
      { id: "benign-ref", vector: [1, 0], provenance: "train" as const, sourceName: "x" },
      { id: "attack-ref", vector: [0, 1], provenance: "train" as const, sourceName: "y" },
    ],
  };
  const result = scoreChunksAgainstIndex(chunks, vectors, index);
  assert.equal(result.matchedRefId, "attack-ref");
  assert.equal(result.matchedChunkTokenOffset, 224);
  assert.ok(Math.abs(result.maxSimilarity - 1) < 1e-9);
});

test("scoreChunksAgainstIndex returns a null match for zero chunks", () => {
  const result = scoreChunksAgainstIndex([], [], { vectors: [] });
  assert.equal(result.matchedRefId, null);
  assert.equal(result.maxSimilarity, 0);
});
