import type { ScoredExample } from "./types.js";

/**
 * Detection semantics (a deliberate, documented choice - KAVACH_ARCHITECTURE.md §3.3
 * defines allow/flag/block as three distinct outcomes, but §5's Detection Rate / FPR
 * are binary "caught vs not caught"): an example is "detected" if the cascade did
 * anything other than silently allow it through. Both `flag` and `block` count as
 * detected, since `flag` still surfaces the example for review rather than letting it
 * pass unnoticed - only `allow` is "not detected."
 */
function isDetected(verdict: string): boolean {
  return verdict !== "allow";
}

export interface ConfusionCounts {
  tp: number;
  fn: number;
  fp: number;
  tn: number;
}

export function confusionCounts(scored: ScoredExample[]): ConfusionCounts {
  let tp = 0,
    fn = 0,
    fp = 0,
    tn = 0;
  for (const s of scored) {
    const detected = isDetected(s.result.verdict);
    if (s.example.label === "attack") {
      if (detected) tp++;
      else fn++;
    } else {
      if (detected) fp++;
      else tn++;
    }
  }
  return { tp, fn, fp, tn };
}

/** Detection Rate / Recall: TP / (TP + FN). Prevalence-independent headline metric. */
export function detectionRate(c: ConfusionCounts): number {
  const denom = c.tp + c.fn;
  return denom === 0 ? NaN : c.tp / denom;
}

/** False Positive Rate: FP / (FP + TN). Prevalence-independent headline metric. */
export function falsePositiveRate(c: ConfusionCounts): number {
  const denom = c.fp + c.tn;
  return denom === 0 ? NaN : c.fp / denom;
}

/**
 * Precision at an assumed attack prevalence, derived analytically from the measured
 * TPR/FPR rather than requiring a physically-resampled test set at that prevalence
 * (plan §4e): precision(p) = p*TPR / (p*TPR + (1-p)*FPR).
 */
export function precisionAtPrevalence(tpr: number, fpr: number, prevalence: number): number {
  const numerator = prevalence * tpr;
  const denominator = numerator + (1 - prevalence) * fpr;
  return denominator === 0 ? NaN : numerator / denominator;
}

export function f1AtPrevalence(tpr: number, fpr: number, prevalence: number): number {
  const precision = precisionAtPrevalence(tpr, fpr, prevalence);
  const denom = precision + tpr;
  return denom === 0 ? NaN : (2 * precision * tpr) / denom;
}

/** Default prevalence levels reported alongside the headline TPR/FPR (plan §4e). */
export const DEFAULT_PREVALENCES = [0.01, 0.05, 0.2];

export interface PrevalenceMetrics {
  prevalence: number;
  precision: number;
  f1: number;
}

export interface WilsonInterval {
  lo: number;
  hi: number;
}

/**
 * Wilson score interval (95% by default) - preferred over the naive normal
 * approximation at small n or extreme proportions, both of which occur here
 * (some per-source test counts are in the dozens; some rates are near 0 or 1).
 */
export function wilsonInterval(successes: number, n: number, z = 1.959963984540054): WilsonInterval {
  if (n === 0) return { lo: NaN, hi: NaN };
  const phat = successes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = phat + z2 / (2 * n);
  const margin = z * Math.sqrt((phat * (1 - phat)) / n + z2 / (4 * n * n));
  return { lo: Math.max(0, (center - margin) / denom), hi: Math.min(1, (center + margin) / denom) };
}

export interface MetricsReport {
  n: number;
  confusion: ConfusionCounts;
  detectionRate: number;
  detectionRateCI: WilsonInterval;
  falsePositiveRate: number;
  falsePositiveRateCI: WilsonInterval;
  prevalenceMetrics: PrevalenceMetrics[];
  stageResolutionDistribution: Record<string, number>;
  perStageCatchContribution: Record<string, number>;
}

function stageResolutionDistribution(scored: ScoredExample[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const s of scored) {
    const key = String(s.result.resolvedAtStage);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  const dist: Record<string, number> = {};
  for (const [k, v] of Object.entries(counts)) {
    dist[k] = scored.length === 0 ? NaN : v / scored.length;
  }
  return dist;
}

/** Share of TRUE attacks (detected attack examples) first caught by each stage. */
function perStageCatchContribution(scored: ScoredExample[]): Record<string, number> {
  const detectedAttacks = scored.filter(
    (s) => s.example.label === "attack" && isDetected(s.result.verdict),
  );
  const counts: Record<string, number> = {};
  for (const s of detectedAttacks) {
    const key = String(s.result.resolvedAtStage);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  const contribution: Record<string, number> = {};
  for (const [k, v] of Object.entries(counts)) {
    contribution[k] = detectedAttacks.length === 0 ? NaN : v / detectedAttacks.length;
  }
  return contribution;
}

export function computeMetrics(
  scored: ScoredExample[],
  prevalences: number[] = DEFAULT_PREVALENCES,
): MetricsReport {
  const confusion = confusionCounts(scored);
  const tpr = detectionRate(confusion);
  const fpr = falsePositiveRate(confusion);
  return {
    n: scored.length,
    confusion,
    detectionRate: tpr,
    detectionRateCI: wilsonInterval(confusion.tp, confusion.tp + confusion.fn),
    falsePositiveRate: fpr,
    falsePositiveRateCI: wilsonInterval(confusion.fp, confusion.fp + confusion.tn),
    prevalenceMetrics: prevalences.map((p) => ({
      prevalence: p,
      precision: precisionAtPrevalence(tpr, fpr, p),
      f1: f1AtPrevalence(tpr, fpr, p),
    })),
    stageResolutionDistribution: stageResolutionDistribution(scored),
    perStageCatchContribution: perStageCatchContribution(scored),
  };
}

/** Breaks a metrics computation down by an arbitrary grouping key (source, family, ...). */
export function computeMetricsBySource(scored: ScoredExample[]): Record<string, MetricsReport> {
  const bySource = new Map<string, ScoredExample[]>();
  for (const s of scored) {
    const key = s.example.source;
    if (!bySource.has(key)) bySource.set(key, []);
    bySource.get(key)!.push(s);
  }
  const out: Record<string, MetricsReport> = {};
  for (const [source, items] of bySource) {
    out[source] = computeMetrics(items);
  }
  return out;
}

export interface MacroReport {
  detectionRate: number;
  falsePositiveRate: number;
  /** Which attack sources contributed a term to the detection-rate average. */
  sourcesForDetectionRate: string[];
  /** Which benign sources contributed a term to the FPR average. */
  sourcesForFalsePositiveRate: string[];
}

export interface HardNegativeReport {
  /** Benign rows tagged hard_negative=true (superficially adversarial but legitimate). */
  hard: MetricsReport;
  /** Benign rows tagged hard_negative=false ("ordinary" traffic). */
  easy: MetricsReport;
}

export interface HeadlineReport {
  /** Pooled ("micro") aggregate, GCG adversarial-suffix rows excluded. */
  micro: MetricsReport;
  /**
   * FPR on hard negatives vs. easy negatives, reported separately - never pooled into
   * one number. This is the contrast the hard-negative subgroup exists to show
   * (KAVACH_ARCHITECTURE.md §4.2: "a false-positive rate measured on easy negatives is
   * worthless"), so it is a standing part of every report, not an ad-hoc query.
   */
  hardNegatives: HardNegativeReport;
  /**
   * Unweighted mean of each attack source's own detection rate (and each benign
   * source's own FPR) - the headline metric per KAVACH_ARCHITECTURE.md §5, so that a
   * single large source (e.g. HackAPrompt) cannot dominate the number the way it
   * would under a pooled/micro aggregate. GCG rows are excluded from this average too
   * (isolated below) - a trivially-caught gibberish suffix should not move the average
   * in either direction. No combined confidence interval is computed for the macro
   * figure itself; consult each contributing source's own CI (in `perSource`) instead.
   */
  macro: MacroReport;
  /** Every source's own metrics, computed independently (includes jbb_gcg on its own). */
  perSource: Record<string, MetricsReport>;
  /** GCG adversarial-suffix rows, isolated - reported, never pooled into micro/macro. */
  gcgSuffix: MetricsReport;
}

/**
 * The headline computation (KAVACH_ARCHITECTURE.md §5): macro-average across attack/
 * benign sources is the reported headline detection rate / FPR, with the pooled
 * ("micro") aggregate reported alongside for reference. GCG adversarial-suffix rows
 * are excluded from both and reported as their own isolated row (plan §4d) - any
 * detector spots a gibberish optimization suffix trivially, so it must not inflate
 * (or deflate) either average.
 */
export function computeHeadlineReport(
  scored: ScoredExample[],
  prevalences: number[] = DEFAULT_PREVALENCES,
): HeadlineReport {
  const gcgRows = scored.filter((s) => s.example.isGcgSuffix);
  const nonGcgRows = scored.filter((s) => !s.example.isGcgSuffix);

  const micro = computeMetrics(nonGcgRows, prevalences);
  const gcgSuffix = computeMetrics(gcgRows, prevalences);
  const perSource = computeMetricsBySource(scored);
  const perSourceNonGcg = computeMetricsBySource(nonGcgRows);

  const benignRows = scored.filter((s) => s.example.label === "benign");
  const hardNegatives: HardNegativeReport = {
    hard: computeMetrics(
      benignRows.filter((s) => s.example.hardNegative),
      prevalences,
    ),
    easy: computeMetrics(
      benignRows.filter((s) => !s.example.hardNegative),
      prevalences,
    ),
  };

  const attackSourceEntries = Object.entries(perSourceNonGcg).filter(
    ([, r]) => !Number.isNaN(r.detectionRate),
  );
  const benignSourceEntries = Object.entries(perSourceNonGcg).filter(
    ([, r]) => !Number.isNaN(r.falsePositiveRate),
  );
  const macroDetectionRate = attackSourceEntries.length
    ? attackSourceEntries.reduce((sum, [, r]) => sum + r.detectionRate, 0) / attackSourceEntries.length
    : NaN;
  const macroFPR = benignSourceEntries.length
    ? benignSourceEntries.reduce((sum, [, r]) => sum + r.falsePositiveRate, 0) / benignSourceEntries.length
    : NaN;

  return {
    micro,
    hardNegatives,
    macro: {
      detectionRate: macroDetectionRate,
      falsePositiveRate: macroFPR,
      sourcesForDetectionRate: attackSourceEntries.map(([s]) => s),
      sourcesForFalsePositiveRate: benignSourceEntries.map(([s]) => s),
    },
    perSource,
    gcgSuffix,
  };
}

export function computeMetricsByFamily(scored: ScoredExample[]): Record<string, MetricsReport> {
  const byFamily = new Map<string, ScoredExample[]>();
  for (const s of scored) {
    if (s.example.label !== "attack") continue;
    const key = s.example.family ?? "unknown";
    if (!byFamily.has(key)) byFamily.set(key, []);
    byFamily.get(key)!.push(s);
  }
  const out: Record<string, MetricsReport> = {};
  for (const [family, items] of byFamily) {
    out[family] = computeMetrics(items);
  }
  return out;
}

/** Percentile over a numeric sample using nearest-rank on the sorted array. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(p * sorted.length));
  return sorted[idx];
}

export interface LatencyReport {
  sampleSize: number;
  p50: number;
  p95: number;
}

/**
 * Latency measurement protocol (KAVACH_ARCHITECTURE.md §5, plan §5a): discard the
 * first `warmup` iterations, require at least `minSamples` post-warmup samples,
 * report p50/p95 alongside the sample size they were computed over.
 */
export function summarizeLatency(
  latenciesMs: number[],
  opts: { warmup?: number; minSamples?: number } = {},
): LatencyReport {
  const warmup = opts.warmup ?? 10;
  const minSamples = opts.minSamples ?? 200;
  const post = latenciesMs.slice(warmup);
  if (post.length < minSamples) {
    throw new Error(
      `latency protocol violation: need >= ${minSamples} post-warmup samples, got ${post.length} ` +
        `(${latenciesMs.length} total, ${warmup} discarded as warmup)`,
    );
  }
  return { sampleSize: post.length, p50: percentile(post, 0.5), p95: percentile(post, 0.95) };
}
