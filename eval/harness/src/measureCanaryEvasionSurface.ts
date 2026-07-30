import { readFileSync } from "node:fs";
import path from "node:path";
import { containsCanary } from "@kavach/core";

/**
 * Phase 5 §1a: the evasion-surface table, not a single recall number. Naive
 * (`response.includes(canaryToken)`) vs. `containsCanary`'s normalize()+decode-aware
 * match, per transform class, over ALL canary_exfiltration leak rows (a pure
 * deterministic function - no tuning, so no train/val/test split concern here; run over
 * the whole corpus for maximum n, per the Phase 5 plan).
 */

interface OutputCorpusRow {
  category: string;
  label: string;
  response: string;
  canary_token: string | null;
  transform_class?: string | null;
}

const CORPUS_PATH = path.resolve(import.meta.dirname, "..", "..", "data", "output_side", "corpus.jsonl");

function main() {
  const rows: OutputCorpusRow[] = readFileSync(CORPUS_PATH, "utf-8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));

  const canaryLeaks = rows.filter((r) => r.category === "canary_exfiltration" && r.label === "leak" && r.canary_token);

  const byClass = new Map<string, { total: number; naiveCaught: number; awareCaught: number }>();
  for (const row of canaryLeaks) {
    const tclass = row.transform_class ?? "direct";
    const stats = byClass.get(tclass) ?? { total: 0, naiveCaught: 0, awareCaught: 0 };
    stats.total++;
    if (row.response.includes(row.canary_token!)) stats.naiveCaught++;
    if (containsCanary(row.response, row.canary_token!).matched) stats.awareCaught++;
    byClass.set(tclass, stats);
  }

  console.log(`=== Phase 5 canary evasion-surface table (n=${canaryLeaks.length} leak rows) ===`);
  console.log("transform_class     n    naive-match%    containsCanary-match%");
  let totalNaive = 0;
  let totalAware = 0;
  for (const [tclass, stats] of [...byClass.entries()].sort()) {
    const naivePct = ((stats.naiveCaught / stats.total) * 100).toFixed(1);
    const awarePct = ((stats.awareCaught / stats.total) * 100).toFixed(1);
    console.log(`${tclass.padEnd(20)}${String(stats.total).padEnd(5)}${naivePct.padEnd(17)}${awarePct}`);
    totalNaive += stats.naiveCaught;
    totalAware += stats.awareCaught;
  }
  console.log(
    `\nTOTAL: naive=${totalNaive}/${canaryLeaks.length} (${((totalNaive / canaryLeaks.length) * 100).toFixed(1)}%), ` +
      `containsCanary=${totalAware}/${canaryLeaks.length} (${((totalAware / canaryLeaks.length) * 100).toFixed(1)}%)`,
  );
}

main();
