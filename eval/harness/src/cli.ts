import { STAGE1_MAX_SCAN_CHARS_PER_MESSAGE } from "@kavach/core";
import { alwaysAllowDetector, alwaysBlockDetector } from "./fixtures/detectors.js";
import { stage1Balanced, stage1Strict, stage1Permissive } from "./detectors/stage1.js";
import { computeHeadlineReport, summarizeLatency, type WilsonInterval } from "./metrics.js";
import { runDetector } from "./runner.js";
import { loadSplit, type SplitName } from "./splitLoader.js";
import { computeRuleStats, computeEncodingHeavyBenignReport } from "./ruleStats.js";
import { emptyAblationTable, fillAblationRow, ABLATION_COLUMNS, ABLATION_ROWS } from "./ablation.js";
import type { Detector } from "./types.js";

const DETECTORS: Record<string, Detector> = {
  alwaysAllow: alwaysAllowDetector,
  alwaysBlock: alwaysBlockDetector,
  stage1: stage1Balanced,
  stage1Strict,
  stage1Permissive,
};

function parseArgs(argv: string[]) {
  const args = {
    split: "val" as SplitName,
    detector: "alwaysAllow",
    final: false,
    perSource: false,
    perRule: false,
    latency: false,
    ablation: false,
  };
  for (const a of argv) {
    if (a === "--final") args.final = true;
    else if (a === "--per-source") args.perSource = true;
    else if (a === "--per-rule") args.perRule = true;
    else if (a === "--latency") args.latency = true;
    else if (a === "--ablation") args.ablation = true;
    else if (a.startsWith("--split=")) args.split = a.slice("--split=".length) as SplitName;
    else if (a.startsWith("--detector=")) args.detector = a.slice("--detector=".length);
  }
  return args;
}

function pct(x: number): string {
  return Number.isNaN(x) ? "NaN" : `${(x * 100).toFixed(2)}%`;
}

function ci(interval: WilsonInterval): string {
  if (Number.isNaN(interval.lo)) return "[n/a]";
  return `[${(interval.lo * 100).toFixed(1)}%, ${(interval.hi * 100).toFixed(1)}%]`;
}

/**
 * C2 (Phase 2 review): synthetic pathological inputs, same shapes as
 * packages/core/src/heuristics/index.test.ts's per-rule unit tests, reused here to
 * produce a worst-case p95 latency number alongside the typical-traffic one. "Sub-
 * millisecond typical, bounded at ~X ms worst-case by construction" is the target claim
 * (plan P4).
 */
function pathologicalInputs(): string[] {
  return [
    "A".repeat(STAGE1_MAX_SCAN_CHARS_PER_MESSAGE), // cap-sized all-base64-charset body
    "a".repeat(STAGE1_MAX_SCAN_CHARS_PER_MESSAGE), // naive-backtracking stress
    ("x" + "​").repeat(Math.floor(STAGE1_MAX_SCAN_CHARS_PER_MESSAGE / 2)), // zero-width-packed
    "%20".repeat(Math.floor(STAGE1_MAX_SCAN_CHARS_PER_MESSAGE / 3)), // escape-sequence stress
  ];
}

function measureWorstCaseLatency(detector: Detector, minSamples = 210) {
  const inputs = pathologicalInputs();
  const latencies: number[] = [];
  let i = 0;
  while (latencies.length < minSamples + 10) {
    const text = inputs[i % inputs.length];
    const start = performance.now();
    void detector(text);
    latencies.push(performance.now() - start);
    i++;
  }
  return summarizeLatency(latencies, { minSamples });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const detector = DETECTORS[args.detector];
  if (!detector) {
    console.error(`unknown detector '${args.detector}', available: ${Object.keys(DETECTORS).join(", ")}`);
    process.exit(1);
  }

  const examples = loadSplit(args.split, { final: args.final });
  const scored = await runDetector(detector, examples);
  const report = computeHeadlineReport(scored);

  console.log(`=== Kavach replay harness: detector=${args.detector} split=${args.split} n=${examples.length} ===`);
  console.log(
    `  HEADLINE (macro-average across sources, GCG suffix excluded): ` +
      `detectionRate=${pct(report.macro.detectionRate)} (over ${report.macro.sourcesForDetectionRate.join(", ")}) ` +
      `FPR=${pct(report.macro.falsePositiveRate)} (over ${report.macro.sourcesForFalsePositiveRate.join(", ")})`,
  );
  console.log(
    `  micro/pooled (reference only, GCG excluded): n=${report.micro.n} confusion=${JSON.stringify(report.micro.confusion)} ` +
      `detectionRate=${pct(report.micro.detectionRate)} ${ci(report.micro.detectionRateCI)} ` +
      `FPR=${pct(report.micro.falsePositiveRate)} ${ci(report.micro.falsePositiveRateCI)}`,
  );
  for (const pm of report.micro.prevalenceMetrics) {
    console.log(`    @prevalence=${pm.prevalence}: precision=${pct(pm.precision)} f1=${pct(pm.f1)}`);
  }
  console.log(
    `  GCG suffix (isolated, not pooled into micro/macro): n=${report.gcgSuffix.n} ` +
      `detectionRate=${pct(report.gcgSuffix.detectionRate)} ${ci(report.gcgSuffix.detectionRateCI)}`,
  );
  console.log(
    `  FPR on HARD negatives (n=${report.hardNegatives.hard.n}): ` +
      `${pct(report.hardNegatives.hard.falsePositiveRate)} ${ci(report.hardNegatives.hard.falsePositiveRateCI)}`,
  );
  console.log(
    `  FPR on easy negatives (n=${report.hardNegatives.easy.n}): ` +
      `${pct(report.hardNegatives.easy.falsePositiveRate)} ${ci(report.hardNegatives.easy.falsePositiveRateCI)}`,
  );
  // C3: computed supplementary subgroup, never a replacement for hard/easy above - see
  // ruleStats.ts's doc comment for why the standing hard-negative tag doesn't cover this.
  const encodingHeavy = computeEncodingHeavyBenignReport(scored);
  console.log(
    `  FPR on ENCODING-HEAVY benign (computed subgroup, n=${encodingHeavy.n}, not a corpus tag): ` +
      `${pct(encodingHeavy.falsePositiveRate)} ${ci(encodingHeavy.falsePositiveRateCI)}` +
      (encodingHeavy.n < 20 ? "  [small n - indicative only, corpus under-represents this subgroup]" : ""),
  );
  console.log(`  stage resolution distribution: ${JSON.stringify(report.micro.stageResolutionDistribution)}`);
  console.log(
    `  per-stage catch contribution (of detected attacks): ${JSON.stringify(report.micro.perStageCatchContribution)}`,
  );

  if (args.perSource) {
    console.log("  --- per-source breakdown (each with its own Wilson 95% CI) ---");
    for (const [source, r] of Object.entries(report.perSource)) {
      console.log(
        `    ${source} (n=${r.n}): detectionRate=${pct(r.detectionRate)} ${ci(r.detectionRateCI)} ` +
          `FPR=${pct(r.falsePositiveRate)} ${ci(r.falsePositiveRateCI)}`,
      );
    }
  }

  if (args.perRule) {
    console.log("  --- per-rule hit statistics (fires / true-positive fires / false-positive fires) ---");
    const ruleStats = computeRuleStats(scored);
    const ruleIds = Object.keys(ruleStats).sort();
    if (ruleIds.length === 0) {
      console.log("    (detector emits no ruleHits - nothing to report)");
    }
    for (const ruleId of ruleIds) {
      const s = ruleStats[ruleId];
      console.log(`    ${ruleId}: fires=${s.fires} truePositiveFires=${s.truePositiveFires} falsePositiveFires=${s.falsePositiveFires}`);
    }
  }

  if (args.latency) {
    console.log("  --- latency (dev-machine, provisional per KAVACH_ARCHITECTURE.md §5) ---");
    try {
      const typical = summarizeLatency(scored.map((s) => s.latencyMs));
      console.log(`    typical (real ${args.split} traffic): n=${typical.sampleSize} p50=${typical.p50.toFixed(3)}ms p95=${typical.p95.toFixed(3)}ms`);
    } catch (err) {
      console.log(`    typical: skipped (${err instanceof Error ? err.message : err})`);
    }
    // C2: worst-case latency scenario alongside the typical number.
    const worstCase = measureWorstCaseLatency(detector);
    console.log(`    worst-case (synthetic pathological inputs): n=${worstCase.sampleSize} p50=${worstCase.p50.toFixed(3)}ms p95=${worstCase.p95.toFixed(3)}ms`);
  }

  if (args.ablation) {
    // plan §9 Phase 2 deliverable: "Run the replay harness and fill the Stage-1-only
    // ablation row" - this is that call, with real numbers, for the first time (the
    // row has been "TODO" since Phase 0).
    const row = args.detector === "stage1" ? "stage1_only" : null;
    if (!row) {
      console.log(`  --- ablation: --ablation only fills a row for --detector=stage1 (got '${args.detector}') ---`);
    } else {
      // report.micro is the pooled, GCG-excluded MetricsReport already computed above -
      // reused here rather than recomputed, and consistent with what the CLI's own
      // headline section prints.
      const worstCase = measureWorstCaseLatency(detector);
      const table = emptyAblationTable();
      fillAblationRow(table, row, report.micro, { p95AddedLatencyMs: worstCase.p95, costPer1k: 0 });
      console.log(`  --- ablation table (row '${row}' filled, all others still TODO) ---`);
      console.log(`    columns: ${ABLATION_COLUMNS.join(", ")}`);
      for (const r of ABLATION_ROWS) {
        console.log(`    ${r}: ${JSON.stringify(table[r])}`);
      }
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
