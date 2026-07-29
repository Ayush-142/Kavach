import type { Sensitivity } from "../heuristics/types.js";

/**
 * A slice of a (possibly long) message, sized to fit the embedding model's context
 * window (KAVACH_ARCHITECTURE.md §3.2, Phase 3 plan B1). `tokenOffset` is the index of
 * this chunk's first content token within the message's full token sequence - used for
 * provenance instead of a character offset, because WordPiece decode() does not
 * losslessly preserve the original text's character spans (see chunk.ts).
 */
export interface EmbeddingChunk {
  text: string;
  tokenOffset: number;
  tokenCount: number;
}

export type ReferenceProvenance = "train" | "external";

/**
 * One vector in the Stage 2 reference index. `provenance: "train"` vectors come from
 * `eval/data/splits/train.jsonl` exclusively (assertBuiltFromTrainOnly); `"external"`
 * vectors come from published attack artifacts (currently: Zou et al. 2023 GCG
 * suffixes) that cannot have train rows because the source itself has zero train rows
 * (see BUGLOG.md's "train jbb_gcg evidence" entry - this field exists specifically so
 * that mistake's shape cannot recur silently for Stage 2).
 */
export interface ReferenceVector {
  id: string;
  vector: number[];
  provenance: ReferenceProvenance;
  sourceName: string;
  clusterId?: string;
}

export interface Stage2IndexMetadata {
  modelId: string;
  /** Hugging Face repo commit hash, pinned - not "main" (B2, Phase 3 review: a
   * floating revision would let the index and the running model silently drift apart
   * from a value that similarity thresholds were tuned against). */
  modelRevision: string;
  quantization: string;
  packageVersion: string;
  /** sha256 of the exact .onnx weights file used to build this index. Checked against
   * the runtime-loaded model's own weights hash at service startup (B2) - val-tuned
   * similarity thresholds are only valid for the exact artifact they were tuned on. */
  weightsSha256: string;
  dim: number;
  builtFromSplit: "train";
  builtAt: string;
  vectorCount: number;
}

export interface Stage2Index {
  metadata: Stage2IndexMetadata;
  vectors: ReferenceVector[];
}

export interface Stage2SensitivityCutoffs {
  flag: number;
  block: number;
}

export type Stage2CutoffTable = Record<Sensitivity, Stage2SensitivityCutoffs>;
