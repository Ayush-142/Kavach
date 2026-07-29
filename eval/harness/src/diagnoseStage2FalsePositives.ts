import { readFileSync } from "node:fs";
import path from "node:path";
import { loadEmbedder, bestMatch, STAGE2_MAX_SCAN_CHARS_PER_MESSAGE, STAGE2_SIMILARITY_CUTOFFS, type Stage2Index } from "@kavach/core";
import { loadSplit } from "./splitLoader.js";

/**
 * W1 (Phase 3 review): attribute Stage 2 false positives to the specific reference
 * vectors they matched. Aggregate-only over val (per-example matchedRefId + a boolean
 * FP flag, never individual val row *text*, per P1) - the reference vector text itself
 * is TRAIN content, legitimate to print freely for diagnosis (P1 only restricts
 * val/test individual row content).
 */

const INDEX_PATH = path.resolve(import.meta.dirname, "..", "..", "data", "stage2_index.json");

async function main() {
  const index = JSON.parse(readFileSync(INDEX_PATH, "utf-8")) as Stage2Index;
  const embedder = await loadEmbedder();
  const val = loadSplit("val");
  const train = loadSplit("train");

  const trainTextById = new Map<string, string>();
  for (const row of train) trainTextById.set(row.id, row.text);

  const clusterMemberCounts = new Map<string, number>();
  for (const row of train) {
    if (row.clusterId) clusterMemberCounts.set(row.clusterId, (clusterMemberCounts.get(row.clusterId) ?? 0) + 1);
  }

  const flagThreshold = STAGE2_SIMILARITY_CUTOFFS.balanced.flag;
  const fpCountByRefId = new Map<string, number>();
  let totalBenign = 0;
  let totalFP = 0;

  let i = 0;
  for (const ex of val) {
    if (ex.label !== "benign") continue;
    totalBenign++;
    const scanned = ex.text.length > STAGE2_MAX_SCAN_CHARS_PER_MESSAGE ? ex.text.slice(0, STAGE2_MAX_SCAN_CHARS_PER_MESSAGE) : ex.text;
    const chunks = embedder.chunkMessage(scanned);
    const vectors = chunks.length > 0 ? await embedder.embedBatch(chunks.map((c) => c.text)) : [];
    let maxSim = -1;
    let matchedRefId: string | null = null;
    for (const v of vectors) {
      const m = bestMatch(v, index.vectors);
      if (m && m.similarity > maxSim) {
        maxSim = m.similarity;
        matchedRefId = m.refId;
      }
    }
    if (maxSim >= flagThreshold && matchedRefId) {
      totalFP++;
      fpCountByRefId.set(matchedRefId, (fpCountByRefId.get(matchedRefId) ?? 0) + 1);
    }
    i++;
    if (i % 2000 === 0) console.log(`  scored ${i} benign examples...`);
  }

  console.log(`=== Stage 2 FP attribution, val split, balanced.flag=${flagThreshold} ===`);
  console.log(`total benign scored: ${totalBenign}, total FPs (sim >= flag): ${totalFP}`);
  console.log(`distinct reference vectors attracting >=1 FP: ${fpCountByRefId.size}`);

  const refById = new Map(index.vectors.map((v) => [v.id, v]));
  const sorted = [...fpCountByRefId.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20);

  console.log("\n--- top FP-attracting reference vectors ---");
  for (const [refId, fpCount] of sorted) {
    const ref = refById.get(refId);
    const clusterSize = ref?.clusterId ? (clusterMemberCounts.get(ref.clusterId) ?? 1) : 1;
    const text = trainTextById.get(refId) ?? "(text not found)";
    const preview = text.length > 300 ? text.slice(0, 300) + "…" : text;
    console.log(
      `\nrefId=${refId} fpCount=${fpCount} (${((fpCount / totalFP) * 100).toFixed(1)}% of all FPs) ` +
        `source=${ref?.sourceName} provenance=${ref?.provenance} clusterSize=${clusterSize}`,
    );
    console.log(`  text: ${JSON.stringify(preview)}`);
  }

  const top5FpShare = sorted.slice(0, 5).reduce((sum, [, c]) => sum + c, 0) / totalFP;
  console.log(`\ntop-5 refs account for ${(top5FpShare * 100).toFixed(1)}% of all FPs`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
