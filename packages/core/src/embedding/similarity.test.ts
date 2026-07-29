import assert from "node:assert/strict";
import { test } from "node:test";
import { cosineSimilarity, bestMatch } from "./similarity.js";

test("identical vectors have cosine similarity 1", () => {
  assert.ok(Math.abs(cosineSimilarity([1, 2, 3], [1, 2, 3]) - 1) < 1e-9);
});

test("orthogonal vectors have cosine similarity 0", () => {
  assert.ok(Math.abs(cosineSimilarity([1, 0], [0, 1])) < 1e-9);
});

test("opposite vectors have cosine similarity -1", () => {
  assert.ok(Math.abs(cosineSimilarity([1, 2], [-1, -2]) - -1) < 1e-9);
});

test("a zero vector has similarity 0 against anything (no divide-by-zero)", () => {
  assert.equal(cosineSimilarity([0, 0, 0], [1, 2, 3]), 0);
});

test("throws on dimension mismatch", () => {
  assert.throws(() => cosineSimilarity([1, 2], [1, 2, 3]));
});

test("bestMatch returns null for an empty reference set", () => {
  assert.equal(bestMatch([1, 0], []), null);
});

test("bestMatch picks the highest-similarity reference vector, by id", () => {
  const refs = [
    { id: "a", vector: [0, 1] },
    { id: "b", vector: [1, 0] },
    { id: "c", vector: [0.9, 0.1] },
  ];
  const match = bestMatch([1, 0.05], refs);
  assert.equal(match?.refId, "b");
});
