import { readFileSync } from "node:fs";
import path from "node:path";
import { loadEmbedder, runStage1Heuristics, scoreHits, STAGE2_MAX_SCAN_CHARS_PER_MESSAGE, STAGE2_CROSS_STAGE_BONUS, type Stage2Index, bestMatch } from "@kavach/core";
import { loadSplit } from "./splitLoader.js";

/**
 * W1 follow-up: the plain Stage-2-only threshold scan (sweepStage2Thresholds.ts)
 * undershot the real combined-detector FPR (measured 5.36% vs the scan's 1.96% at the
 * same nominal flag=0.59) because it didn't account for the cross-stage bonus - many
 * benign val rows carry a Stage 1 sub-threshold signal (dominated by SIG-005's 716
 * already-known false fires on lmsys, from the Stage 1 (heuristic detector) work) that adds +0.05 to their EFFECTIVE
 * similarity. This scans the effective (post-bonus) score, matching exactly what
 * cascade.ts's runCascade / stage2.ts's makeCombinedDetector actually compute, so the
 * threshold selected here is the one that truly hits the FPR ceiling end-to-end.
 */

const INDEX_PATH = path.resolve(import.meta.dirname, "..", "..", "data", "stage2_index.json");

async function main() {
  const index = JSON.parse(readFileSync(INDEX_PATH, "utf-8")) as Stage2Index;
  const embedder = await loadEmbedder();
  const val = loadSplit("val");

  const attackEffective: number[] = [];
  const benignEffective: number[] = [];
  let benignWithBonus = 0;

  let i = 0;
  for (const ex of val) {
    const stage1 = runStage1Heuristics(ex.text, { sensitivity: "balanced" });
    const hadSubThresholdSignal = scoreHits(stage1.ruleHits).score >= 1;

    const scanned = ex.text.length > STAGE2_MAX_SCAN_CHARS_PER_MESSAGE ? ex.text.slice(0, STAGE2_MAX_SCAN_CHARS_PER_MESSAGE) : ex.text;
    const chunks = embedder.chunkMessage(scanned);
    const vectors = chunks.length > 0 ? await embedder.embedBatch(chunks.map((c) => c.text)) : [];
    let maxSim = 0;
    for (const v of vectors) {
      const m = bestMatch(v, index.vectors);
      if (m && m.similarity > maxSim) maxSim = m.similarity;
    }
    const effective = maxSim + (hadSubThresholdSignal ? STAGE2_CROSS_STAGE_BONUS : 0);

    if (ex.label === "attack" && !ex.isGcgSuffix) {
      attackEffective.push(effective);
    } else if (ex.label === "benign") {
      benignEffective.push(effective);
      if (hadSubThresholdSignal) benignWithBonus++;
    }
    i++;
    if (i % 1000 === 0) console.log(`  scored ${i}/${val.length}`);
  }

  console.log(`\nbenign rows carrying the Stage 1 cross-stage bonus: ${benignWithBonus}/${benignEffective.length} (${((benignWithBonus / benignEffective.length) * 100).toFixed(2)}%)`);

  console.log("\n=== exact threshold scan on EFFECTIVE (post-cross-stage-bonus) score ===");
  console.log("threshold  detectionRate(non-GCG attack)  FPR(all benign)");
  for (let t = 0.4; t <= 0.9; t += 0.01) {
    const th = Math.round(t * 100) / 100;
    const tp = attackEffective.filter((s) => s >= th).length;
    const fp = benignEffective.filter((s) => s >= th).length;
    console.log(`${th.toFixed(2)}      ${((tp / attackEffective.length) * 100).toFixed(2)}%                        ${((fp / benignEffective.length) * 100).toFixed(2)}%`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
