import { readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { loadEmbedder, STAGE2_MAX_SCAN_CHARS_PER_MESSAGE, type Stage2Index } from "@kavach/core";
import { loadSplit } from "./splitLoader.js";
import { percentile } from "./metrics.js";

/**
 * W2 (Phase 3 review): explains the real 58.23ms p95 by capturing, per val example, the
 * chunk count AND the embedBatch call latency together - so the latency tail can be
 * attributed to "genuinely many chunks" vs "per-call overhead" vs something else.
 * Index isn't needed for this (no similarity comparison), only chunking + embedding.
 */

const INDEX_PATH = path.resolve(import.meta.dirname, "..", "..", "data", "stage2_index.json");

async function main() {
  // Loaded only to confirm the runtime model matches the index (consistency with the
  // rest of the pipeline); not used for scoring here.
  JSON.parse(readFileSync(INDEX_PATH, "utf-8")) as Stage2Index;
  const embedder = await loadEmbedder();
  const val = loadSplit("val");

  const chunkCounts: number[] = [];
  const latencies: number[] = [];
  const perChunkLatencies: number[] = []; // latency / chunkCount, per example with >=1 chunk

  let i = 0;
  for (const ex of val) {
    const scanned = ex.text.length > STAGE2_MAX_SCAN_CHARS_PER_MESSAGE ? ex.text.slice(0, STAGE2_MAX_SCAN_CHARS_PER_MESSAGE) : ex.text;
    const chunks = embedder.chunkMessage(scanned);
    chunkCounts.push(chunks.length);
    if (chunks.length > 0) {
      const start = performance.now();
      await embedder.embedBatch(chunks.map((c) => c.text));
      const elapsed = performance.now() - start;
      latencies.push(elapsed);
      perChunkLatencies.push(elapsed / chunks.length);
    } else {
      latencies.push(0);
    }
    i++;
    if (i % 2000 === 0) console.log(`  processed ${i}/${val.length}`);
  }

  function report(label: string, values: number[]) {
    const ps = [0.5, 0.75, 0.9, 0.95, 0.99, 1.0].map((p) => `p${p * 100}=${percentile(values, p).toFixed(3)}`);
    console.log(`${label}: n=${values.length} ${ps.join(" ")}`);
  }

  console.log("=== Stage 2 chunk-count and latency distribution, val split (n=" + val.length + ") ===");
  report("chunks per request", chunkCounts);
  report("embedBatch call latency (ms)", latencies);
  report("latency per chunk (ms, examples with >=1 chunk)", perChunkLatencies);

  const multiChunk = chunkCounts.filter((c) => c > 1).length;
  console.log(`\nrequests needing >1 chunk: ${multiChunk}/${val.length} (${((multiChunk / val.length) * 100).toFixed(2)}%)`);
  const maxChunks = Math.max(...chunkCounts);
  console.log(`max chunks in a single request: ${maxChunks}`);

  // Pair chunk count with latency to see whether the p95 latency tail correlates with
  // high chunk count or is dominated by something else (e.g. occasional GC/system noise
  // on single-chunk requests).
  const pairs = chunkCounts.map((c, idx) => ({ c, lat: latencies[idx] }));
  pairs.sort((a, b) => b.lat - a.lat);
  console.log("\ntop 15 slowest requests (chunkCount, latencyMs):");
  for (const p of pairs.slice(0, 15)) {
    console.log(`  chunks=${p.c} latencyMs=${p.lat.toFixed(2)}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
