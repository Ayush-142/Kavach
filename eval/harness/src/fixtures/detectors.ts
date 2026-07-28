import type { Detector } from "../types.js";

/** Trivial plumbing-test detector: forwards everything. Used to prove 0%/0% (plan §8). */
export const alwaysAllowDetector: Detector = () => ({
  verdict: "allow",
  resolvedAtStage: "none",
});

/** Trivial plumbing-test detector: blocks everything. Used to prove 100%/100% (plan §8). */
export const alwaysBlockDetector: Detector = () => ({
  verdict: "block",
  resolvedAtStage: 1,
});
