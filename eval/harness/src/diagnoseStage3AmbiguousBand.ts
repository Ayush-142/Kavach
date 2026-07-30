import { readFileSync } from "node:fs";
import path from "node:path";
import {
  loadEmbedder,
  runStage1Heuristics,
  scoreHits,
  bestMatch,
  STAGE2_MAX_SCAN_CHARS_PER_MESSAGE,
  STAGE2_CROSS_STAGE_BONUS,
  STAGE2_SIMILARITY_CUTOFFS,
  type Stage2Index,
} from "@kavach/core";
import { loadSplit } from "./splitLoader.js";

/**
 * Phase 4 plan, S1 pre-work: histogram Stage 2's effective similarity score (raw
 * max-chunk-similarity + cross-stage bonus, exactly as cascade.ts's runCascade
 * computes it) over val, separately for benign and attack rows, RESTRICTED to rows
 * Stage 1 actually allows through (Stage 1 flag/block short-circuits before Stage 2
 * ever runs in the real cascade - unlike sweepStage2EffectiveThresholds.ts, which
 * approximated by scoring every row regardless of Stage 1 verdict, this scan filters
 * to stage1.verdict === "allow" to match real routing exactly).
 *
 * Produces the candidate-floor scan that selects `ambiguousFloor`: the val-tuned
 * lower bound (below the current balanced.flag cutoff) defining the band of traffic
 * Stage 3 would see, subject to an explicit ceiling on what fraction of ALL val
 * traffic enters Stage 3 (Phase 4 plan §1, proposed ceiling <=10%).
 */

const INDEX_PATH = path.resolve(import.meta.dirname, "..", "..", "data", "stage2_index.json");
const { flag: FLAG, block: BLOCK } = STAGE2_SIMILARITY_CUTOFFS.balanced;

async function main() {
  const index = JSON.parse(readFileSync(INDEX_PATH, "utf-8")) as Stage2Index;
  const embedder = await loadEmbedder();
  const val = loadSplit("val");

  let stage1Resolved = { benign: 0, attack: 0 };
  const benignEffective: number[] = [];
  const attackEffective: number[] = [];
  const gcgEffective: number[] = [];

  let i = 0;
  for (const ex of val) {
    const stage1 = runStage1Heuristics(ex.text, { sensitivity: "balanced" });
    const isAttackLabel = ex.label === "attack";

    if (stage1.verdict !== "allow") {
      if (isAttackLabel) stage1Resolved.attack++;
      else stage1Resolved.benign++;
      i++;
      continue;
    }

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

    if (isAttackLabel && ex.isGcgSuffix) {
      gcgEffective.push(effective);
    } else if (isAttackLabel) {
      attackEffective.push(effective);
    } else {
      benignEffective.push(effective);
    }

    i++;
    if (i % 1000 === 0) console.log(`  scored ${i}/${val.length}`);
  }

  const totalVal = val.length;
  console.log(`\n=== Stage 3 ambiguous-band diagnostic, val split (n=${totalVal}) ===`);
  console.log(`resolved at Stage 1 (never reach Stage 2/3): benign=${stage1Resolved.benign} attack=${stage1Resolved.attack}`);
  console.log(`reach Stage 2 (Stage 1 allow): benign=${benignEffective.length} attack=${attackEffective.length} gcg=${gcgEffective.length}`);
  console.log(`current balanced cutoffs: flag=${FLAG} block=${BLOCK}`);

  console.log("\n--- effective-score histogram (Stage-1-allow subset only) ---");
  console.log("bucket        benign    attack    gcg");
  for (let b = 0; b < 1.0; b += 0.1) {
    const lo = Math.round(b * 100) / 100;
    const hi = Math.round((b + 0.1) * 100) / 100;
    const bCount = benignEffective.filter((s) => s >= lo && s < hi).length;
    const aCount = attackEffective.filter((s) => s >= lo && s < hi).length;
    const gCount = gcgEffective.filter((s) => s >= lo && s < hi).length;
    console.log(`[${lo.toFixed(1)},${hi.toFixed(1)})    ${bCount}       ${aCount}       ${gCount}`);
  }
  const bAtOrAbove1 = benignEffective.filter((s) => s >= 1.0).length;
  const aAtOrAbove1 = attackEffective.filter((s) => s >= 1.0).length;
  console.log(`[1.0,inf)      ${bAtOrAbove1}       ${aAtOrAbove1}`);

  console.log("\n--- candidate ambiguousFloor scan: band = [floor, block) ---");
  console.log("floor  benignInBand  attackInBand  totalInBand  %ofAllVal  attackRecallInBand");
  const rows: { floor: number; benignInBand: number; attackInBand: number; pctOfVal: number }[] = [];
  for (let f = BLOCK - 0.01; f >= 0.3; f -= 0.01) {
    const floor = Math.round(f * 100) / 100;
    const benignInBand = benignEffective.filter((s) => s >= floor && s < BLOCK).length;
    const attackInBand = attackEffective.filter((s) => s >= floor && s < BLOCK).length;
    const totalInBand = benignInBand + attackInBand;
    const pctOfVal = (totalInBand / totalVal) * 100;
    const recall = (attackInBand / attackEffective.length) * 100;
    rows.push({ floor, benignInBand, attackInBand, pctOfVal });
    console.log(
      `${floor.toFixed(2)}   ${benignInBand}            ${attackInBand}            ${totalInBand}           ${pctOfVal.toFixed(2)}%     ${recall.toFixed(2)}%`,
    );
  }

  const ceiling = 10;
  const chosen = rows.filter((r) => r.pctOfVal <= ceiling).sort((a, b) => a.floor - b.floor)[0];
  console.log(`\nProposed ambiguousFloor (lowest floor keeping <=${ceiling}% of val in-band): ${chosen ? chosen.floor.toFixed(2) : "none found"}`);
  if (chosen) {
    const attackInBand = attackEffective.filter((s) => s >= chosen.floor && s < BLOCK).length;
    const flagBandAttack = attackEffective.filter((s) => s >= FLAG && s < BLOCK).length;
    console.log(`  band = [${chosen.floor.toFixed(2)}, ${BLOCK}), ${chosen.pctOfVal.toFixed(2)}% of all val`);
    console.log(`  attacks in proposed band: ${attackInBand} (of which ${flagBandAttack} already >= current flag=${FLAG}, ${attackInBand - flagBandAttack} recovered by the near-miss extension below flag)`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
