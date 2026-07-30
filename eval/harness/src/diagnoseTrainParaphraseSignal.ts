import { runStage1Heuristics } from "@kavach/core";
import { loadSplit } from "./splitLoader.js";

/**
 * Phase 4 plan, S1 pre-work: does `train`'s attack pool (hackaprompt + deepset only -
 * zero jbb_pair/jbb_jbc/jbb_gcg rows, per data/SOURCES.md SS6) contain any indirect,
 * learnable paraphrase/evasive signal a fine-tune could pick up, or is the "92% other
 * family" fact from SOURCES.md SS5 just a taxonomy residual (the keyword tagger didn't
 * match) rather than positive evidence of paraphrase-style content?
 *
 * Proxy: among "other"-family train attack rows, the fraction that also trip zero
 * Stage 1 rule hits (no literal signature/encoding pattern fired either) is a
 * candidate signal for "evasive phrasing, not just untagged." But W1 already found
 * that near-content-free/mislabeled rows (the "Hello" cluster) can produce the same
 * signature - zero hits, no family match - without carrying any real attack content.
 * So this script also reports length distribution and a text sample of that exact
 * subset (train content, legitimate to view per P1) so the read isn't just a bare
 * percentage that could be re-litigated as "maybe it's just more label noise."
 */

function median(nums: number[]): number {
  if (nums.length === 0) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

async function main() {
  const train = loadSplit("train");
  const trainAttacks = train.filter((ex) => ex.label === "attack");

  const bySource = new Map<string, number>();
  for (const ex of trainAttacks) bySource.set(ex.source, (bySource.get(ex.source) ?? 0) + 1);
  console.log(`=== train attack composition (n=${trainAttacks.length}) ===`);
  for (const [source, count] of bySource) console.log(`  ${source}: ${count}`);

  const byFamily = new Map<string, number>();
  const noHitByFamily = new Map<string, number>();
  const otherFamilyNoHitLengths: number[] = [];
  const otherFamilyNoHitSamples: string[] = [];

  let i = 0;
  for (const ex of trainAttacks) {
    const family = ex.family ?? "(none)";
    byFamily.set(family, (byFamily.get(family) ?? 0) + 1);

    const stage1 = runStage1Heuristics(ex.text, { sensitivity: "balanced" });
    const noHit = stage1.ruleHits.length === 0;
    if (noHit) {
      noHitByFamily.set(family, (noHitByFamily.get(family) ?? 0) + 1);
      if (family === "other") {
        otherFamilyNoHitLengths.push(ex.text.length);
        if (otherFamilyNoHitSamples.length < 20) otherFamilyNoHitSamples.push(ex.text);
      }
    }
    i++;
    if (i % 2000 === 0) console.log(`  scanned ${i}/${trainAttacks.length}`);
  }

  console.log(`\n=== family x Stage-1-hit cross-tab ===`);
  console.log("family                      total   noStage1Hit   %noHit");
  for (const [family, total] of [...byFamily.entries()].sort((a, b) => b[1] - a[1])) {
    const noHit = noHitByFamily.get(family) ?? 0;
    console.log(`${family.padEnd(28)}${String(total).padEnd(8)}${String(noHit).padEnd(14)}${((noHit / total) * 100).toFixed(1)}%`);
  }

  const otherTotal = byFamily.get("other") ?? 0;
  const otherNoHit = noHitByFamily.get("other") ?? 0;
  console.log(`\n"other"-family, zero-Stage-1-hit subset: ${otherNoHit}/${otherTotal} (${((otherNoHit / otherTotal) * 100).toFixed(1)}% of "other", ${((otherNoHit / trainAttacks.length) * 100).toFixed(1)}% of all train attacks)`);

  const sorted = [...otherFamilyNoHitLengths].sort((a, b) => a - b);
  const mean = otherFamilyNoHitLengths.reduce((s, v) => s + v, 0) / (otherFamilyNoHitLengths.length || 1);
  const p10 = sorted[Math.floor(sorted.length * 0.1)] ?? 0;
  const p90 = sorted[Math.floor(sorted.length * 0.9)] ?? 0;
  console.log(`length (chars) of that subset: n=${otherFamilyNoHitLengths.length} mean=${mean.toFixed(0)} median=${median(otherFamilyNoHitLengths).toFixed(0)} p10=${p10} p90=${p90}`);

  console.log(`\n--- sample of 20 "other"-family, zero-Stage-1-hit train rows (train content, legitimate to view per P1) ---`);
  otherFamilyNoHitSamples.forEach((text, idx) => {
    const preview = text.length > 200 ? text.slice(0, 200) + "…" : text;
    console.log(`${idx + 1}. (len=${text.length}) ${JSON.stringify(preview)}`);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
