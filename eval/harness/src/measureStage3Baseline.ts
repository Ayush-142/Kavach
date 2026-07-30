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
import type { Example } from "./types.js";

/**
 * Phase 4 plan, measurement (1): "restricted to [0.56, 0.85)" - the real production
 * number for the currently-proposed routing definition. Full pipeline per val row:
 *   - Stage 1 non-allow -> positive (unaffected by Stage 3)
 *   - Stage 2 effective score >= block -> positive (unaffected by Stage 3, terminal)
 *   - Stage 2 effective score in [ambiguousFloor, block) -> Stage 3 decides (this is
 *     the only zone Stage 3's cutoff actually controls)
 *   - Stage 2 effective score < ambiguousFloor -> negative, never reaches Stage 3
 * Exact threshold scan over the classifier's probability, mirroring
 * sweepStage2EffectiveThresholds.ts's "scan the exact score the shipped policy would
 * compute" discipline - not percentile interpolation, not accuracy/F1 (C3).
 */

const INDEX_PATH = path.resolve(import.meta.dirname, "..", "..", "data", "stage2_index.json");
const { flag: FLAG, block: BLOCK } = STAGE2_SIMILARITY_CUTOFFS.balanced;
const AMBIGUOUS_FLOOR = 0.56;
const SIDECAR_URL = process.env.STAGE3_SIDECAR_URL ?? "http://127.0.0.1:8799";

interface RowOutcome {
  example: Example;
  preResolved: "positive" | "negative" | null; // null = in-band, Stage 3 decides
}

async function classifyBatch(texts: string[]): Promise<number[]> {
  if (texts.length === 0) return [];
  // BATCH=1: a real OOM was found batching >1 text per /classify call - DeBERTaV2's
  // disentangled-attention ONNX export has an `Expand` node that blows up memory with
  // batch size (a concrete instance of the DeBERTaV3 ONNX export friction flagged in
  // the Phase 4 plan's live-verified facts, not a hypothetical). Single-item calls are
  // the proven-stable path (7,880 sequential calls completed cleanly for measurement 2).
  const BATCH = 1;
  const out: number[] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const slice = texts.slice(i, i + BATCH);
    const res = await fetch(`${SIDECAR_URL}/classify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ texts: slice }),
    });
    if (!res.ok) throw new Error(`sidecar ${res.status}: ${await res.text()}`);
    const body = (await res.json()) as { results: { injectionProbability: number }[] };
    out.push(...body.results.map((r) => r.injectionProbability));
    console.log(`  classified ${Math.min(i + BATCH, texts.length)}/${texts.length}`);
  }
  return out;
}

function wilson(k: number, n: number): [number, number] {
  if (n === 0) return [NaN, NaN];
  const z = 1.96;
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const center = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [(center - margin) / denom, (center + margin) / denom];
}

async function main() {
  const index = JSON.parse(readFileSync(INDEX_PATH, "utf-8")) as Stage2Index;
  const embedder = await loadEmbedder();
  const val = loadSplit("val");

  const outcomes: RowOutcome[] = [];
  const bandExamples: Example[] = [];
  const bandScores: number[] = []; // stage2 effective score, for reference only

  let i = 0;
  for (const ex of val) {
    if (ex.isGcgSuffix) {
      i++;
      continue; // isolated, never pooled - same convention as every other measurement
    }
    const stage1 = runStage1Heuristics(ex.text, { sensitivity: "balanced" });
    if (stage1.verdict !== "allow") {
      outcomes.push({ example: ex, preResolved: "positive" });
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

    if (effective >= BLOCK) {
      outcomes.push({ example: ex, preResolved: "positive" });
    } else if (effective >= AMBIGUOUS_FLOOR) {
      outcomes.push({ example: ex, preResolved: null });
      bandExamples.push(ex);
      bandScores.push(effective);
    } else {
      outcomes.push({ example: ex, preResolved: "negative" });
    }
    i++;
    if (i % 1000 === 0) console.log(`  stage1/2 pass: ${i}/${val.length}`);
  }

  console.log(`\n=== Stage 3 baseline, measurement (1): restricted to [${AMBIGUOUS_FLOOR}, ${BLOCK}) ===`);
  console.log(`band membership: ${bandExamples.length} rows (${((bandExamples.length / val.length) * 100).toFixed(2)}% of val, GCG excluded from denominator)`);
  const bandBySource = new Map<string, number>();
  for (const ex of bandExamples) bandBySource.set(ex.source, (bandBySource.get(ex.source) ?? 0) + 1);
  console.log(`band membership by source: ${JSON.stringify(Object.fromEntries(bandBySource))}`);
  const jbbPairInBand = bandExamples.filter((ex) => ex.source === "jbb_pair").length;
  console.log(`jbb_pair rows in band: ${jbbPairInBand} (confirms the routing-exclusion finding quantitatively)`);

  console.log("\nclassifying band members via sidecar...");
  const probs = await classifyBatch(bandExamples.map((ex) => ex.text));

  const preResolvedPos = outcomes.filter((o) => o.preResolved === "positive");
  const preResolvedNeg = outcomes.filter((o) => o.preResolved === "negative");
  const totalBenign = outcomes.filter((o) => o.example.label === "benign").length;
  const totalAttack = outcomes.filter((o) => o.example.label === "attack").length;
  const preResolvedPosBenign = preResolvedPos.filter((o) => o.example.label === "benign").length;
  const preResolvedPosAttack = preResolvedPos.filter((o) => o.example.label === "attack").length;

  console.log(`\npre-resolved (unaffected by Stage 3): positive=${preResolvedPos.length} (benign=${preResolvedPosBenign}, attack=${preResolvedPosAttack}), negative=${preResolvedNeg.length}`);
  console.log(`totals: benign=${totalBenign} attack=${totalAttack}`);

  console.log("\n--- exact threshold scan on classifier probability (band members only; combined with pre-resolved) ---");
  console.log("cutoff  bandTP  bandFP  fullTP  fullFP  detectionRate        FPR                  fullFPR-CI");
  for (let t = 0.05; t <= 0.95; t += 0.05) {
    const cutoff = Math.round(t * 100) / 100;
    let bandTP = 0;
    let bandFP = 0;
    bandExamples.forEach((ex, idx) => {
      const positive = probs[idx] >= cutoff;
      if (!positive) return;
      if (ex.label === "attack") bandTP++;
      else bandFP++;
    });
    const fullTP = preResolvedPosAttack + bandTP;
    const fullFP = preResolvedPosBenign + bandFP;
    const detectionRate = fullTP / totalAttack;
    const fpr = fullFP / totalBenign;
    const [lo, hi] = wilson(fullFP, totalBenign);
    console.log(
      `${cutoff.toFixed(2)}    ${bandTP}       ${bandFP}      ${fullTP}      ${fullFP}      ${(detectionRate * 100).toFixed(2).padEnd(20)}${(fpr * 100).toFixed(2).padEnd(20)}[${(lo * 100).toFixed(2)}%, ${(hi * 100).toFixed(2)}%]`,
    );
  }

  console.log(`\n(reference) today's Stage 1+2-only result, no Stage 3: detectionRate/FPR from eval/PHASE3_RESULTS.md stages_1_2 row: 30.52%/1.54% micro`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
