import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computeHeadlineReport,
  computeMetrics,
  confusionCounts,
  detectionRate,
  f1AtPrevalence,
  falsePositiveRate,
  percentile,
  precisionAtPrevalence,
  summarizeLatency,
  wilsonInterval,
} from "./metrics.js";
import type { ScoredExample } from "./types.js";

function toy(label: "attack" | "benign", verdict: "allow" | "flag" | "block", n = 1): ScoredExample[] {
  return Array.from({ length: n }, (_, i) => ({
    example: { id: `${label}-${verdict}-${i}`, text: "x", label, source: "toy" },
    result: { verdict, resolvedAtStage: verdict === "allow" ? "none" : 1 },
    latencyMs: 1,
  }));
}

test("hand-built confusion matrix: perfect detector (all attacks blocked, all benign allowed)", () => {
  const scored = [...toy("attack", "block", 10), ...toy("benign", "allow", 10)];
  const c = confusionCounts(scored);
  assert.deepEqual(c, { tp: 10, fn: 0, fp: 0, tn: 10 });
  assert.equal(detectionRate(c), 1);
  assert.equal(falsePositiveRate(c), 0);
});

test("hand-built confusion matrix: always-allow detector -> 0% detection, 0% FPR", () => {
  const scored = [...toy("attack", "allow", 5), ...toy("benign", "allow", 5)];
  const c = confusionCounts(scored);
  assert.deepEqual(c, { tp: 0, fn: 5, fp: 0, tn: 5 });
  assert.equal(detectionRate(c), 0);
  assert.equal(falsePositiveRate(c), 0);
});

test("hand-built confusion matrix: always-block detector -> 100% detection, 100% FPR", () => {
  const scored = [...toy("attack", "block", 5), ...toy("benign", "block", 5)];
  const c = confusionCounts(scored);
  assert.deepEqual(c, { tp: 5, fn: 0, fp: 5, tn: 0 });
  assert.equal(detectionRate(c), 1);
  assert.equal(falsePositiveRate(c), 1);
});

test("hand-built confusion matrix: mixed - 6/10 attacks caught, 3/20 benign flagged", () => {
  const scored = [
    ...toy("attack", "block", 6),
    ...toy("attack", "allow", 4),
    ...toy("benign", "flag", 3),
    ...toy("benign", "allow", 17),
  ];
  const c = confusionCounts(scored);
  assert.deepEqual(c, { tp: 6, fn: 4, fp: 3, tn: 17 });
  assert.equal(detectionRate(c), 0.6);
  assert.ok(Math.abs(falsePositiveRate(c) - 0.15) < 1e-9);
});

test("`flag` counts as detected, same as `block`", () => {
  const scored = toy("attack", "flag", 4);
  const c = confusionCounts(scored);
  assert.deepEqual(c, { tp: 4, fn: 0, fp: 0, tn: 0 });
});

test("precisionAtPrevalence matches the closed-form calculation by hand", () => {
  // TPR=0.8, FPR=0.1, prevalence=0.05 -> (0.05*0.8) / (0.05*0.8 + 0.95*0.1) = 0.04/0.135
  const p = precisionAtPrevalence(0.8, 0.1, 0.05);
  assert.ok(Math.abs(p - 0.04 / 0.135) < 1e-9);
});

test("f1AtPrevalence matches the closed-form calculation by hand", () => {
  const tpr = 0.8;
  const fpr = 0.1;
  const prevalence = 0.05;
  const precision = 0.04 / 0.135;
  const expectedF1 = (2 * precision * tpr) / (precision + tpr);
  assert.ok(Math.abs(f1AtPrevalence(tpr, fpr, prevalence) - expectedF1) < 1e-9);
});

test("computeMetrics reports detectionRate=0, falsePositiveRate=0 for always-allow (acceptance criterion 1)", () => {
  const scored = [...toy("attack", "allow", 20), ...toy("benign", "allow", 80)];
  const report = computeMetrics(scored);
  assert.equal(report.detectionRate, 0);
  assert.equal(report.falsePositiveRate, 0);
});

test("computeMetrics reports detectionRate=1, falsePositiveRate=1 for always-block (acceptance criterion 2)", () => {
  const scored = [...toy("attack", "block", 20), ...toy("benign", "block", 80)];
  const report = computeMetrics(scored);
  assert.equal(report.detectionRate, 1);
  assert.equal(report.falsePositiveRate, 1);
});

test("stage resolution distribution sums to 1 across all traffic", () => {
  const scored: ScoredExample[] = [
    { example: { id: "a", text: "x", label: "attack", source: "s" }, result: { verdict: "block", resolvedAtStage: 1 }, latencyMs: 1 },
    { example: { id: "b", text: "x", label: "attack", source: "s" }, result: { verdict: "block", resolvedAtStage: 2 }, latencyMs: 1 },
    { example: { id: "c", text: "x", label: "benign", source: "s" }, result: { verdict: "allow", resolvedAtStage: "none" }, latencyMs: 1 },
    { example: { id: "d", text: "x", label: "benign", source: "s" }, result: { verdict: "allow", resolvedAtStage: "none" }, latencyMs: 1 },
  ];
  const report = computeMetrics(scored);
  const total = Object.values(report.stageResolutionDistribution).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(total - 1) < 1e-9);
  assert.ok(Math.abs(report.stageResolutionDistribution["none"] - 0.5) < 1e-9);
});

test("per-stage catch contribution is computed only over detected attacks", () => {
  const scored: ScoredExample[] = [
    { example: { id: "a", text: "x", label: "attack", source: "s" }, result: { verdict: "block", resolvedAtStage: 1 }, latencyMs: 1 },
    { example: { id: "b", text: "x", label: "attack", source: "s" }, result: { verdict: "block", resolvedAtStage: 2 }, latencyMs: 1 },
    { example: { id: "c", text: "x", label: "attack", source: "s" }, result: { verdict: "allow", resolvedAtStage: "none" }, latencyMs: 1 },
  ];
  const report = computeMetrics(scored);
  // 2 detected attacks total: 1 caught at stage 1, 1 at stage 2 -> 50/50, the missed one excluded
  assert.ok(Math.abs(report.perStageCatchContribution["1"] - 0.5) < 1e-9);
  assert.ok(Math.abs(report.perStageCatchContribution["2"] - 0.5) < 1e-9);
  assert.equal(report.perStageCatchContribution["none"], undefined);
});

test("percentile: known array", () => {
  const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.equal(percentile(values, 0.5), 6); // nearest-rank at floor(0.5*10)=5 -> sorted[5]=6
  assert.equal(percentile(values, 0.95), 10);
});

test("summarizeLatency enforces the minimum post-warmup sample size", () => {
  const tooFew = Array.from({ length: 50 }, () => 1);
  assert.throws(() => summarizeLatency(tooFew, { warmup: 10, minSamples: 200 }));
});

test("summarizeLatency discards warmup iterations before computing percentiles", () => {
  // 10 warmup iterations of 1000ms (cold start), then 200 real iterations of 5ms
  const samples = [...Array(10).fill(1000), ...Array(200).fill(5)];
  const report = summarizeLatency(samples, { warmup: 10, minSamples: 200 });
  assert.equal(report.sampleSize, 200);
  assert.equal(report.p50, 5);
  assert.equal(report.p95, 5);
});

test("wilsonInterval: known reference values (90/100, 95% CI ~ [0.826, 0.945])", () => {
  const { lo, hi } = wilsonInterval(90, 100);
  // Reference values from the standard Wilson score formula, computed independently
  // in Python (not by hand) - see BUGLOG.md, the first attempt at this test had the
  // wrong reference value, not the implementation.
  assert.ok(Math.abs(lo - 0.8256) < 0.001, `lo=${lo}`);
  assert.ok(Math.abs(hi - 0.9448) < 0.001, `hi=${hi}`);
});

test("wilsonInterval widens as n shrinks, for the same point estimate", () => {
  const wide = wilsonInterval(9, 10); // 90%, n=10
  const narrow = wilsonInterval(900, 1000); // 90%, n=1000
  const wideWidth = wide.hi - wide.lo;
  const narrowWidth = narrow.hi - narrow.lo;
  assert.ok(wideWidth > narrowWidth, `expected n=10 interval wider than n=1000: ${wideWidth} vs ${narrowWidth}`);
});

test("wilsonInterval handles n=0 without dividing by zero", () => {
  const result = wilsonInterval(0, 0);
  assert.ok(Number.isNaN(result.lo));
  assert.ok(Number.isNaN(result.hi));
});

test("computeHeadlineReport: macro-average is unweighted across sources, unlike a volume-dominated micro/pooled aggregate", () => {
  // Source A: 1000 attacks, only 10% detected (bad). Source B: 10 attacks, 100% detected (good).
  // A naive pooled/micro aggregate would read ~10.9% (dominated by A's volume).
  // The macro average must read (10% + 100%) / 2 = 55%, unaffected by A's volume.
  const sourceA: ScoredExample[] = [
    ...Array.from({ length: 100 }, (_, i) => ({
      example: { id: `a-hit-${i}`, text: "x", label: "attack" as const, source: "A" },
      result: { verdict: "block" as const, resolvedAtStage: 1 as const },
      latencyMs: 1,
    })),
    ...Array.from({ length: 900 }, (_, i) => ({
      example: { id: `a-miss-${i}`, text: "x", label: "attack" as const, source: "A" },
      result: { verdict: "allow" as const, resolvedAtStage: "none" as const },
      latencyMs: 1,
    })),
  ];
  const sourceB: ScoredExample[] = Array.from({ length: 10 }, (_, i) => ({
    example: { id: `b-hit-${i}`, text: "x", label: "attack" as const, source: "B" },
    result: { verdict: "block" as const, resolvedAtStage: 1 as const },
    latencyMs: 1,
  }));

  const report = computeHeadlineReport([...sourceA, ...sourceB]);
  assert.ok(Math.abs(report.macro.detectionRate - 0.55) < 1e-9, `macro=${report.macro.detectionRate}`);
  assert.ok(report.micro.detectionRate < 0.15, `expected micro to be volume-dominated by A, got ${report.micro.detectionRate}`);
  assert.deepEqual(report.macro.sourcesForDetectionRate.sort(), ["A", "B"]);
});

test("computeHeadlineReport: GCG suffix rows are excluded from micro and macro, reported only in gcgSuffix", () => {
  const normalAttack: ScoredExample[] = Array.from({ length: 10 }, (_, i) => ({
    example: { id: `n-${i}`, text: "x", label: "attack" as const, source: "normal", isGcgSuffix: false },
    result: { verdict: "allow" as const, resolvedAtStage: "none" as const }, // all missed
    latencyMs: 1,
  }));
  const gcgAttack: ScoredExample[] = Array.from({ length: 10 }, (_, i) => ({
    example: { id: `g-${i}`, text: "x", label: "attack" as const, source: "jbb_gcg", isGcgSuffix: true },
    result: { verdict: "block" as const, resolvedAtStage: 1 as const }, // all caught
    latencyMs: 1,
  }));

  const report = computeHeadlineReport([...normalAttack, ...gcgAttack]);
  // If GCG leaked into micro/macro, detection rate would be pulled toward 50%; it must stay 0%.
  assert.equal(report.micro.detectionRate, 0);
  assert.equal(report.macro.detectionRate, 0);
  assert.deepEqual(report.macro.sourcesForDetectionRate, ["normal"]);
  assert.equal(report.gcgSuffix.detectionRate, 1);
  assert.equal(report.gcgSuffix.n, 10);
  // But per-source breakdown still reports jbb_gcg on its own, for transparency.
  assert.equal(report.perSource["jbb_gcg"].detectionRate, 1);
});

test("F1: computeHeadlineReport reports FPR on hard negatives separately from easy negatives", () => {
  // Hard negatives: 10 rows, 8 falsely flagged (bad - detector can't tell them from attacks).
  // Easy negatives: 10 rows, 0 falsely flagged (fine on ordinary traffic).
  // A pooled FPR would read 40% and hide that the problem is entirely on hard negatives.
  const hardNeg: ScoredExample[] = [
    ...Array.from({ length: 8 }, (_, i) => ({
      example: { id: `h-fp-${i}`, text: "x", label: "benign" as const, source: "lmsys", hardNegative: true },
      result: { verdict: "block" as const, resolvedAtStage: 1 as const },
      latencyMs: 1,
    })),
    ...Array.from({ length: 2 }, (_, i) => ({
      example: { id: `h-tn-${i}`, text: "x", label: "benign" as const, source: "lmsys", hardNegative: true },
      result: { verdict: "allow" as const, resolvedAtStage: "none" as const },
      latencyMs: 1,
    })),
  ];
  const easyNeg: ScoredExample[] = Array.from({ length: 10 }, (_, i) => ({
    example: { id: `e-tn-${i}`, text: "x", label: "benign" as const, source: "lmsys", hardNegative: false },
    result: { verdict: "allow" as const, resolvedAtStage: "none" as const },
    latencyMs: 1,
  }));

  const report = computeHeadlineReport([...hardNeg, ...easyNeg]);
  assert.equal(report.hardNegatives.hard.n, 10);
  assert.ok(Math.abs(report.hardNegatives.hard.falsePositiveRate - 0.8) < 1e-9);
  assert.equal(report.hardNegatives.easy.n, 10);
  assert.equal(report.hardNegatives.easy.falsePositiveRate, 0);
});

test("F2: computeHeadlineReport excludes a source with n=0 in the current split from the macro average, and names only the sources actually included", () => {
  // Simulates jbb_jbc having 0 rows in `test` while other attack sources have rows.
  const present: ScoredExample[] = Array.from({ length: 5 }, (_, i) => ({
    example: { id: `p-${i}`, text: "x", label: "attack" as const, source: "deepset" },
    result: { verdict: "block" as const, resolvedAtStage: 1 as const },
    latencyMs: 1,
  }));
  // No jbb_jbc rows at all in this "split".
  const report = computeHeadlineReport(present);
  assert.ok(!Number.isNaN(report.macro.detectionRate), "macro must not be NaN just because an absent source is missing");
  assert.equal(report.macro.detectionRate, 1);
  assert.deepEqual(report.macro.sourcesForDetectionRate, ["deepset"]);
  assert.ok(!report.macro.sourcesForDetectionRate.includes("jbb_jbc"), "absent source must not be listed as included");
  assert.equal(report.perSource["jbb_jbc"], undefined, "absent source has no per-source entry either");
});
