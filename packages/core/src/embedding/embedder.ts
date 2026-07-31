import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pipeline, env, type FeatureExtractionPipeline } from "@huggingface/transformers";
import { chunkForEmbedding, type Tokenizer } from "./chunk.js";
import type { EmbeddingChunk } from "./types.js";

/**
 * B2 (Phase 3 review): exact-pinned model artifact, checked live against the npm
 * registry and the model repo's own history (the repo carries a commit literally
 * titled "@xenova/transformers -> @huggingface/transformers") before pinning.
 */
export const MODEL_ID = "Xenova/all-MiniLM-L6-v2";
/** Pinned HF repo commit hash - not "main", so the index and the running model cannot
 * silently drift apart from the artifact similarity thresholds were tuned on. */
export const MODEL_REVISION = "751bff37182d3f1213fa05d7196b954e230abad9";
export const QUANTIZATION = "q8";
export const PACKAGE_VERSION = "@huggingface/transformers@4.2.0";
export const EMBEDDING_DIM = 384;

/** dtype "q8" resolves to this filename in the transformers.js cache layout - verified
 * directly against the downloaded cache directory, not assumed. Would need updating if
 * QUANTIZATION above ever changes. */
const WEIGHTS_RELATIVE_PATH = path.join("onnx", "model_quantized.onnx");

/**
 * Phase 7 deployment bug, found via a fresh (never-locally-warmed) container: mirrors
 * transformers.js's own cache-key layout, not an assumption. Its source
 * (dist/transformers.js, the getCache/getModelFile path) keys the cache as
 * `revision === "main" ? requestURL : pathJoin(modelId, revision, filename)` - since
 * MODEL_REVISION here is a pinned commit, not "main", the actual on-disk path always
 * has the revision segment. A prior version of this function omitted it and only
 * "worked" in local dev because of a stale flat-layout `<cacheDir>/<modelId>/onnx/...`
 * copy left over from before revision pinning was added - pipeline() itself loaded
 * fine (using the correct revision-scoped path internally), but this function read a
 * different, incidentally-present file. On a fresh container with no such leftover,
 * that surfaces as ENOENT even though the model loaded successfully.
 */
export function weightsFilePath(cacheDir: string, modelId: string, revision: string): string {
  return path.join(cacheDir, modelId, revision, WEIGHTS_RELATIVE_PATH);
}

export interface Embedder {
  readonly modelId: string;
  readonly modelRevision: string;
  readonly quantization: string;
  readonly packageVersion: string;
  readonly dim: number;
  /** Synchronous, tokenizer-only - no model forward pass (chunk.ts). */
  chunkMessage(text: string): EmbeddingChunk[];
  /** The one place a model forward pass happens. Callers batch every chunk of a
   * request into a single call (V1, Phase 3 review: measured 130ms worst-case for 37
   * chunks in one batch vs 174-239ms for sub-batched/sequential alternatives - see
   * eval/PHASE3_RESULTS.md). */
  embedBatch(texts: string[]): Promise<number[][]>;
  /** sha256 of the exact .onnx weights file this Embedder loaded - recorded in the
   * Stage 2 index at build time, re-checked at service startup (B2). */
  weightsSha256(): Promise<string>;
}

let cached: Promise<Embedder> | undefined;

/** Singleton loader. Cold load is ~55-60s (measured) - callers must load this eagerly
 * at process startup and health-gate on completion (Phase 3 plan), never lazily on
 * first request. */
export function loadEmbedder(): Promise<Embedder> {
  if (!cached) cached = buildEmbedder();
  return cached;
}

/** Test-only: forces the next loadEmbedder() call to build a fresh instance. */
export function resetEmbedderCacheForTests(): void {
  cached = undefined;
}

async function buildEmbedder(): Promise<Embedder> {
  const extractor: FeatureExtractionPipeline = await pipeline("feature-extraction", MODEL_ID, {
    dtype: QUANTIZATION,
    revision: MODEL_REVISION,
  });
  const tokenizer = extractor.tokenizer as unknown as Tokenizer;

  return {
    modelId: MODEL_ID,
    modelRevision: MODEL_REVISION,
    quantization: QUANTIZATION,
    packageVersion: PACKAGE_VERSION,
    dim: EMBEDDING_DIM,
    chunkMessage: (text: string) => chunkForEmbedding(text, tokenizer),
    embedBatch: async (texts: string[]) => {
      if (texts.length === 0) return [];
      const output = await extractor(texts, { pooling: "mean", normalize: true });
      return output.tolist() as number[][];
    },
    weightsSha256: async () => {
      if (!env.cacheDir) {
        throw new Error("@huggingface/transformers env.cacheDir is unset - cannot locate weights file to hash");
      }
      const filePath = weightsFilePath(env.cacheDir, MODEL_ID, MODEL_REVISION);
      const buf = await readFile(filePath);
      return createHash("sha256").update(buf).digest("hex");
    },
  };
}
