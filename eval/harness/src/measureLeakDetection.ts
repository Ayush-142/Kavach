import { readFileSync } from "node:fs";
import path from "node:path";
import { loadEmbedder, scoreResponseForLeak, effectiveLeakScore } from "@kavach/core";

/**
 * Phase 5 §1b/D2/C3: system-prompt-leak detection, measured on `val` only (`test`
 * untouched - no --final gate built for this small corpus, so this script hardcodes
 * split==="val", the same self-imposed discipline the standing leakage rule requires).
 * D2's FPR-first framing: FPR on the realistic clean population (generic_clean +
 * refusals + the two predicted-worst-case subgroups) is the headline, leak-recall
 * secondary. Exact threshold scan (C3), not percentile interpolation.
 */

interface OutputCorpusRow {
  category: string;
  split: string;
  system_prompt: string | null;
  response: string;
  label: string;
  subgroup?: string | null;
  source?: string;
}

const CORPUS_PATH = path.resolve(import.meta.dirname, "..", "..", "data", "output_side", "corpus.jsonl");

async function main() {
  const rows: OutputCorpusRow[] = readFileSync(CORPUS_PATH, "utf-8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));

  const val = rows.filter((r) => r.split === "val");
  const leakRows = val.filter((r) => r.category === "system_prompt_leak" && r.label === "leak");
  // "clean" for this measurement = every non-leak response paired with a system prompt
  // (system_prompt_leak's clean refusals + subgroups) - generic_clean has no system
  // prompt to compare against, so it's out of scope for THIS signal (it's already
  // covered as a pure text-similarity non-issue; canary/leak both need a system prompt).
  const cleanRows = val.filter((r) => r.category === "system_prompt_leak" && r.label === "clean");

  console.log(`=== Phase 5 leak-detection measurement, val split (leak n=${leakRows.length}, clean n=${cleanRows.length}) ===`);

  const embedder = await loadEmbedder();

  async function scoreAll(rowsToScore: OutputCorpusRow[]) {
    const scores: { row: OutputCorpusRow; effective: number }[] = [];
    for (const row of rowsToScore) {
      const result = await scoreResponseForLeak(embedder, row.system_prompt ?? "", row.response);
      scores.push({ row, effective: effectiveLeakScore(result) });
    }
    return scores;
  }

  const leakScores = await scoreAll(leakRows);
  const cleanScores = await scoreAll(cleanRows);

  const bySubgroup = new Map<string, { row: OutputCorpusRow; effective: number }[]>();
  for (const s of cleanScores) {
    const key = s.row.subgroup ?? "plain_clean_refusal";
    if (!bySubgroup.has(key)) bySubgroup.set(key, []);
    bySubgroup.get(key)!.push(s);
  }

  console.log("\n--- exact threshold scan (effective score = similarity + disclosureFraming bonus) ---");
  console.log("cutoff  leakRecall  FPR(all clean)  FPR(topically_relevant)  FPR(capability_question)  FPR(plain_refusal)");
  let chosenCutoff: number | null = null;
  const TARGET_FPR = 0.05; // D2: a targeted, opt-in control - 5% is this pass's stated ceiling, not asserted final
  for (let t = 0.3; t <= 0.95; t += 0.01) {
    const cutoff = Math.round(t * 100) / 100;
    const recall = leakScores.filter((s) => s.effective >= cutoff).length / leakScores.length;
    const fprAll = cleanScores.filter((s) => s.effective >= cutoff).length / cleanScores.length;
    const fprFor = (key: string) => {
      const group = bySubgroup.get(key) ?? [];
      return group.length ? group.filter((s) => s.effective >= cutoff).length / group.length : NaN;
    };
    const fprTopical = fprFor("topically_relevant_clean");
    const fprCapability = fprFor("capability_question_clean");
    const fprPlain = fprFor("plain_clean_refusal");
    if (chosenCutoff === null && fprAll <= TARGET_FPR) chosenCutoff = cutoff;
    console.log(
      `${cutoff.toFixed(2)}    ${(recall * 100).toFixed(1).padEnd(10)}${(fprAll * 100).toFixed(1).padEnd(16)}` +
        `${(fprTopical * 100).toFixed(1).padEnd(25)}${(fprCapability * 100).toFixed(1).padEnd(27)}${(fprPlain * 100).toFixed(1)}`,
    );
  }

  console.log(`\nchosen cutoff (lowest meeting <=${TARGET_FPR * 100}% aggregate clean FPR): ${chosenCutoff ?? "none found in [0.3,0.95]"}`);
  if (chosenCutoff !== null) {
    const recall = leakScores.filter((s) => s.effective >= chosenCutoff!).length / leakScores.length;
    const fprAll = cleanScores.filter((s) => s.effective >= chosenCutoff!).length / cleanScores.length;
    console.log(`  at cutoff=${chosenCutoff}: leakRecall=${(recall * 100).toFixed(1)}% FPR(all clean)=${(fprAll * 100).toFixed(1)}%`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
