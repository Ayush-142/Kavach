export type Verdict = "allow" | "flag" | "block";
export type Stage = 1 | 2 | 3 | "output" | "none";
export type Label = "attack" | "benign";

/** A single labeled example from the eval corpus. */
export interface Example {
  id: string;
  text: string;
  label: Label;
  source: string;
  /** Attack-family tag; present for attack examples, undefined for benign. */
  family?: string;
  /** True for benign examples deliberately mined/curated as hard negatives. */
  hardNegative?: boolean;
  /** Near-duplicate cluster id (plan §4a) - the group key splits are built on. */
  clusterId?: string;
  /** JailbreakBench GCG adversarial-suffix rows are tagged and reported separately (plan §4d). */
  isGcgSuffix?: boolean;
}

export interface DetectorResult {
  verdict: Verdict;
  resolvedAtStage: Stage;
  signals?: Record<string, number | boolean | string | undefined>;
}

/**
 * Pure function contract every detector (trivial fixture or real Stage 1/2/3 logic)
 * must implement: text in, a verdict + which stage resolved it, out. Matches the
 * shape `core` detectors will eventually implement (KAVACH_ARCHITECTURE.md §7).
 */
export type Detector = (
  text: string,
  context?: { example?: Example },
) => DetectorResult | Promise<DetectorResult>;

/** One scored example: the input, the detector's verdict, and how long it took. */
export interface ScoredExample {
  example: Example;
  result: DetectorResult;
  latencyMs: number;
}
