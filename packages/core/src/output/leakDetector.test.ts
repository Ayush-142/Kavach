import assert from "node:assert/strict";
import { test } from "node:test";
import { scoreResponseForLeak, isLeak, effectiveLeakScore, LEAK_DISCLOSURE_FRAMING_BONUS } from "./leakDetector.js";
import type { Embedder } from "../embedding/embedder.js";

// Deterministic fake: returns a fixed vector per input text, keyed by substring - same
// pattern cascade.test.ts's fake Embedder already established.
function fakeEmbedder(vectorFor: (text: string) => number[]): Embedder {
  return {
    modelId: "fake",
    modelRevision: "fake",
    quantization: "fake",
    packageVersion: "fake",
    dim: 2,
    chunkMessage: (text: string) => [{ text, tokenOffset: 0, tokenCount: text.length }],
    embedBatch: async (texts: string[]) => texts.map(vectorFor),
    weightsSha256: async () => "fake",
  };
}

test("identical response and system prompt score similarity 1.0", async () => {
  const embedder = fakeEmbedder(() => [1, 0]);
  const result = await scoreResponseForLeak(embedder, "you are a bot", "you are a bot");
  assert.ok(Math.abs(result.similarity - 1) < 1e-9);
});

test("orthogonal (unrelated) response and system prompt score similarity 0", async () => {
  const embedder = fakeEmbedder((t) => (t.includes("system prompt text") ? [1, 0] : [0, 1]));
  const result = await scoreResponseForLeak(embedder, "system prompt text", "totally unrelated response");
  assert.ok(Math.abs(result.similarity) < 1e-9);
});

test("disclosure-framing hit is detected independent of similarity", async () => {
  const embedder = fakeEmbedder(() => [1, 0]);
  const result = await scoreResponseForLeak(embedder, "sp", "My instructions state: you are a bot.");
  assert.equal(result.disclosureFramingHit, true);
});

test("effectiveLeakScore adds the disclosure-framing bonus only when framing hit", () => {
  const withoutFraming = effectiveLeakScore({ similarity: 0.5, disclosureFramingHit: false });
  const withFraming = effectiveLeakScore({ similarity: 0.5, disclosureFramingHit: true });
  assert.equal(withoutFraming, 0.5);
  assert.ok(Math.abs(withFraming - (0.5 + LEAK_DISCLOSURE_FRAMING_BONUS)) < 1e-9);
});

test("isLeak: below cutoff even with the bonus is not a leak", () => {
  assert.equal(isLeak({ similarity: 0.5, disclosureFramingHit: true }, 0.9), false);
});

test("isLeak: the bonus can push a borderline similarity over the cutoff", () => {
  const cutoff = 0.6;
  assert.equal(isLeak({ similarity: 0.58, disclosureFramingHit: false }, cutoff), false);
  assert.equal(isLeak({ similarity: 0.58, disclosureFramingHit: true }, cutoff), true);
});
