import { alwaysAllowDetector, alwaysBlockDetector } from "./fixtures/detectors.js";
import { computeHeadlineReport, type WilsonInterval } from "./metrics.js";
import { runDetector } from "./runner.js";
import { loadSplit, type SplitName } from "./splitLoader.js";
import type { Detector } from "./types.js";

const DETECTORS: Record<string, Detector> = {
  alwaysAllow: alwaysAllowDetector,
  alwaysBlock: alwaysBlockDetector,
};

function parseArgs(argv: string[]) {
  const args = { split: "val" as SplitName, detector: "alwaysAllow", final: false, perSource: false };
  for (const a of argv) {
    if (a === "--final") args.final = true;
    else if (a === "--per-source") args.perSource = true;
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
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
