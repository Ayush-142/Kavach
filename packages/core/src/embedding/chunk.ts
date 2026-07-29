import { STAGE2_CHUNK_STRIDE_TOKENS, STAGE2_CHUNK_WINDOW_TOKENS } from "../heuristics/limits.js";
import type { EmbeddingChunk } from "./types.js";

/** Minimal surface this module needs from the loaded tokenizer - narrower than the full
 * @huggingface/transformers tokenizer type, so chunk logic stays unit-testable with a
 * hand-built fake tokenizer instead of the real ~22MB model artifact. */
export interface Tokenizer {
  encode(text: string, opts?: { add_special_tokens?: boolean }): number[];
  decode(ids: number[], opts?: { skip_special_tokens?: boolean }): string;
}

/**
 * Splits `text` into overlapping windows sized to the embedding model's context window
 * (B1, Phase 3 review). Chunking is token-exact (via the model's own tokenizer), not an
 * approximate char/token ratio - the ratio is only ever used for a priori worst-case cap
 * sizing (limits.ts), never for the actual chunk boundaries here.
 *
 * Provenance is tracked by token offset, not character offset: WordPiece `decode()`
 * lowercases and re-joins subwords, so it does not losslessly reconstruct the original
 * text's character spans. A token offset is exact and still fully answers "which part of
 * this message matched," which is what provenance is for.
 */
export function chunkForEmbedding(
  text: string,
  tokenizer: Tokenizer,
  opts: { windowTokens?: number; strideTokens?: number } = {},
): EmbeddingChunk[] {
  const windowTokens = opts.windowTokens ?? STAGE2_CHUNK_WINDOW_TOKENS;
  const strideTokens = opts.strideTokens ?? STAGE2_CHUNK_STRIDE_TOKENS;
  if (strideTokens <= 0 || strideTokens > windowTokens) {
    throw new Error(`invalid chunk stride ${strideTokens} for window ${windowTokens}`);
  }

  const ids = tokenizer.encode(text, { add_special_tokens: false });
  if (ids.length === 0) return [];

  const chunks: EmbeddingChunk[] = [];
  for (let start = 0; start < ids.length; start += strideTokens) {
    const windowIds = ids.slice(start, start + windowTokens);
    chunks.push({
      text: tokenizer.decode(windowIds, { skip_special_tokens: true }),
      tokenOffset: start,
      tokenCount: windowIds.length,
    });
    if (start + windowTokens >= ids.length) break;
  }
  return chunks;
}
