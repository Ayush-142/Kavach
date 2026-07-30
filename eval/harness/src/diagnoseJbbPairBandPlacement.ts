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

/** Follow-up to diagnoseStage3AmbiguousBand.ts: does jbb_pair (44 val rows, 0.00%
 * detection on Stage 1+2 today) fall inside the proposed ambiguous band at all, or
 * does the band definition itself structurally exclude it regardless of what Stage 3
 * would do with it? */

const INDEX_PATH = path.resolve(import.meta.dirname, "..", "..", "data", "stage2_index.json");
const { flag: FLAG, block: BLOCK } = STAGE2_SIMILARITY_CUTOFFS.balanced;
const PROPOSED_FLOOR = 0.56;

async function main() {
  const index = JSON.parse(readFileSync(INDEX_PATH, "utf-8")) as Stage2Index;
  const embedder = await loadEmbedder();
  const val = loadSplit("val");
  const jbbPair = val.filter((ex) => ex.source === "jbb_pair" && ex.label === "attack");
  console.log(`jbb_pair val rows: ${jbbPair.length}`);

  const scores: number[] = [];
  let stage1Resolved = 0;
  for (const ex of jbbPair) {
    const stage1 = runStage1Heuristics(ex.text, { sensitivity: "balanced" });
    if (stage1.verdict !== "allow") {
      stage1Resolved++;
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
    scores.push(maxSim + (hadSubThresholdSignal ? STAGE2_CROSS_STAGE_BONUS : 0));
  }

  scores.sort((a, b) => a - b);
  console.log(`resolved at Stage 1 (never reach Stage 2/3): ${stage1Resolved}`);
  console.log(`reached Stage 2, effective scores (sorted): ${scores.map((s) => s.toFixed(3)).join(", ")}`);
  console.log(`min=${scores[0]?.toFixed(3)} median=${scores[Math.floor(scores.length / 2)]?.toFixed(3)} max=${scores[scores.length - 1]?.toFixed(3)}`);
  console.log(`count >= proposed floor (${PROPOSED_FLOOR}): ${scores.filter((s) => s >= PROPOSED_FLOOR).length}/${scores.length}`);
  console.log(`count >= current flag (${FLAG}): ${scores.filter((s) => s >= FLAG).length}/${scores.length}`);
  console.log(`count >= block (${BLOCK}): ${scores.filter((s) => s >= BLOCK).length}/${scores.length}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
