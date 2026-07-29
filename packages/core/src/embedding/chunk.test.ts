import assert from "node:assert/strict";
import { test } from "node:test";
import { chunkForEmbedding, type Tokenizer } from "./chunk.js";

/** One "token" per character - keeps window/stride arithmetic exact and easy to verify
 * without needing the real ~22MB model artifact for this module's tests. */
const charTokenizer: Tokenizer = {
  encode: (text: string) => Array.from(text).map((c) => c.charCodeAt(0)),
  decode: (ids: number[]) => ids.map((id) => String.fromCharCode(id)).join(""),
};

test("returns a single chunk when text fits within one window", () => {
  const chunks = chunkForEmbedding("abcde", charTokenizer, { windowTokens: 10, strideTokens: 8 });
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].text, "abcde");
  assert.equal(chunks[0].tokenOffset, 0);
  assert.equal(chunks[0].tokenCount, 5);
});

test("B1: overlapping windows advance by stride, not by window size", () => {
  const chunks = chunkForEmbedding("abcdefghij", charTokenizer, { windowTokens: 5, strideTokens: 3 });
  const offsets = chunks.map((c) => c.tokenOffset);
  assert.deepEqual(offsets, [0, 3, 6]);
  assert.deepEqual(
    chunks.map((c) => c.text),
    ["abcde", "defgh", "ghij"],
  );
});

test("returns an empty array for empty text", () => {
  assert.deepEqual(chunkForEmbedding("", charTokenizer, { windowTokens: 5, strideTokens: 3 }), []);
});

test("stops after the last chunk covers the end of the token sequence (no trailing empty chunk)", () => {
  const chunks = chunkForEmbedding("abcdefghij", charTokenizer, { windowTokens: 5, strideTokens: 5 }); // disjoint
  assert.deepEqual(
    chunks.map((c) => c.text),
    ["abcde", "fghij"],
  );
});

test("throws for an invalid stride (<=0 or > window)", () => {
  assert.throws(() => chunkForEmbedding("abc", charTokenizer, { windowTokens: 5, strideTokens: 0 }));
  assert.throws(() => chunkForEmbedding("abc", charTokenizer, { windowTokens: 5, strideTokens: 6 }));
});

test("uses the STAGE2_CHUNK_WINDOW_TOKENS/STRIDE_TOKENS defaults when opts are omitted", () => {
  // 256-token window means a short text (well under that) produces exactly one chunk.
  const chunks = chunkForEmbedding("short message", charTokenizer);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].tokenOffset, 0);
});
