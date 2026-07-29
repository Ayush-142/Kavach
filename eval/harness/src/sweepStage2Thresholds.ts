import { readFileSync } from "node:fs";
import path from "node:path";
import { loadEmbedder, STAGE2_MAX_SCAN_CHARS_PER_MESSAGE, type Stage2Index, bestMatch } from "@kavach/core";
import { loadSplit } from "./splitLoader.js";
import { percentile } from "./metrics.js";

/**
 * Val-only, aggregate-only threshold sweep (P1 discipline, same carve-out Stage 1's
 * tuning used): prints the DISTRIBUTION of Stage 2's raw max-similarity score, split by
 * label, so cutoffs can be picked from percentiles - never from individual row content.
 * GCG rows are reported separately (excluded from the main attack distribution) per
 * KAVACH_ARCHITECTURE.md §5's isolation rule - pooling them in would let one technique's
 * catchability move the whole distribution.
 */

const INDEX_PATH = path.resolve(import.meta.dirname, "..", "..", "data", "stage2_index.json");

async function main() {
  const index = JSON.parse(readFileSync(INDEX_PATH, "utf-8")) as Stage2Index;
  const embedder = await loadEmbedder();
  const val = loadSplit("val");

  const attackScores: number[] = [];
  const gcgScores: number[] = [];
  const benignScores: number[] = [];
  const hardNegativeScores: number[] = [];

  let i = 0;
  for (const ex of val) {
    const scanned = ex.text.length > STAGE2_MAX_SCAN_CHARS_PER_MESSAGE ? ex.text.slice(0, STAGE2_MAX_SCAN_CHARS_PER_MESSAGE) : ex.text;
    const chunks = embedder.chunkMessage(scanned);
    const vectors = chunks.length > 0 ? await embedder.embedBatch(chunks.map((c) => c.text)) : [];
    let maxSim = 0;
    for (const v of vectors) {
      const m = bestMatch(v, index.vectors);
      if (m && m.similarity > maxSim) maxSim = m.similarity;
    }
    if (ex.label === "attack") {
      if (ex.isGcgSuffix) gcgScores.push(maxSim);
      else attackScores.push(maxSim);
    } else {
      benignScores.push(maxSim);
      if (ex.hardNegative) hardNegativeScores.push(maxSim);
    }
    i++;
    if (i % 1000 === 0) console.log(`  scored ${i}/${val.length}`);
  }

  function report(label: string, scores: number[]) {
    if (scores.length === 0) {
      console.log(`${label}: n=0`);
      return;
    }
    const ps = [0.5, 0.75, 0.9, 0.95, 0.99, 1.0].map((p) => `p${p * 100}=${percentile(scores, p).toFixed(4)}`);
    console.log(`${label}: n=${scores.length} ${ps.join(" ")}`);
  }

  console.log("=== Stage 2 raw max-similarity distribution, val split (aggregate only, P1) ===");
  report("attack (non-GCG)", attackScores);
  report("GCG suffix (isolated)", gcgScores);
  report("benign (all)", benignScores);
  report("benign (hard negative)", hardNegativeScores);

  // W1 (Phase 3 review): exact threshold scan (not percentile interpolation) so the
  // "maximize detection subject to FPR <= 2% on val" selection is precise, not eyeballed.
  console.log("\n=== exact threshold scan (aggregate counts only) ===");
  console.log("threshold  detectionRate(non-GCG attack)  FPR(all benign)");
  const candidates: number[] = [];
  for (let t = 0.4; t <= 0.95; t += 0.01) candidates.push(Math.round(t * 100) / 100);
  for (const t of candidates) {
    const tp = attackScores.filter((s) => s >= t).length;
    const fp = benignScores.filter((s) => s >= t).length;
    const detectionRate = tp / attackScores.length;
    const fpr = fp / benignScores.length;
    console.log(`${t.toFixed(2)}      ${(detectionRate * 100).toFixed(2)}%                        ${(fpr * 100).toFixed(2)}%`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
