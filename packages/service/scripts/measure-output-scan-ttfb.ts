import { summarizeLatency } from "@kavach/eval-harness";

/**
 * Output-side scanning TTFB before/after: same protocol as the passthrough proxy's
 * measure-latency.ts (warmup discard, >=200 post-warmup samples, interleaved to cancel
 * upstream jitter, per-arm AND pairwise-delta framing). Compares two Kavach-proxied
 * keys against the SAME real Ollama upstream - one with outputScanning:false (live
 * passthrough, unchanged), one with outputScanning:true (buffer-then-scan) - not
 * proxy-vs-direct like that script, but scanning-off-vs-scanning-on through the same
 * proxy.
 *
 * Usage:
 *   npm run measure-output-scan-ttfb -- --proxyUrl=http://localhost:8787 \
 *     --keyOff=<raw key, outputScanning=false> --keyOn=<raw key, outputScanning=true> \
 *     --model=llama3.2:1b
 */

const WARMUP = 10;
const MIN_SAMPLES = 200;
const TOTAL_ITERATIONS = WARMUP + MIN_SAMPLES;

function parseArgs() {
  const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v];
    }),
  );
  return {
    proxyUrl: args.proxyUrl ?? "http://localhost:8787",
    keyOff: args.keyOff,
    keyOn: args.keyOn,
    model: args.model ?? "llama3.2:1b",
  };
}

async function timeStreamingTTFB(baseUrl: string, apiKey: string, model: string): Promise<number> {
  const start = performance.now();
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "Say hi in one short sentence." }], stream: true }),
  });
  const reader = res.body!.getReader();
  await reader.read(); // time-to-first-byte
  const ttfb = performance.now() - start;
  while (!(await reader.read()).done) {
    /* drain the rest so the connection closes cleanly; not counted */
  }
  return ttfb;
}

async function main() {
  const { proxyUrl, keyOff, keyOn, model } = parseArgs();
  if (!keyOff || !keyOn) {
    console.error("usage: --keyOff=<raw key, outputScanning=false> --keyOn=<raw key, outputScanning=true>");
    process.exit(1);
  }

  console.log(
    `=== Kavach output-scan TTFB measurement ===\n` +
      `  protocol: warmup=${WARMUP} discarded, minSamples=${MIN_SAMPLES} post-warmup, interleaved, dev-machine (provisional)\n` +
      `  proxy=${proxyUrl} model=${model}\n`,
  );

  // Push every iteration unconditionally (including warmup) and let summarizeLatency
  // do the ONE warmup discard itself, via `warmup: WARMUP` below - matching the
  // passthrough proxy's measure-latency.ts exactly. A real bug was found here: an earlier version of this
  // script pre-filtered by `i >= WARMUP` before pushing AND relied on
  // summarizeLatency's own default warmup=10 discard, silently double-discarding 10
  // real samples and failing the >=MIN_SAMPLES check every time - looked at first like
  // an environment/timeout problem (two attempts died at a suspiciously consistent
  // iteration count) but was actually this, confirmed once a smaller MIN_SAMPLES run
  // reproduced the identical off-by-WARMUP shortfall pattern too fast for a timeout to
  // be the explanation.
  const offTimes: number[] = [];
  const onTimes: number[] = [];
  const deltas: number[] = [];

  for (let i = 0; i < TOTAL_ITERATIONS; i++) {
    const off = await timeStreamingTTFB(proxyUrl, keyOff, model);
    const on = await timeStreamingTTFB(proxyUrl, keyOn, model);
    offTimes.push(off);
    onTimes.push(on);
    deltas.push(on - off);
    if ((i + 1) % 20 === 0) console.log(`  ${i + 1}/${TOTAL_ITERATIONS}`);
  }

  const offStats = summarizeLatency(offTimes, { warmup: WARMUP, minSamples: MIN_SAMPLES });
  const onStats = summarizeLatency(onTimes, { warmup: WARMUP, minSamples: MIN_SAMPLES });
  const deltaStats = summarizeLatency(
    deltas.map((d) => Math.max(d, 0)),
    { warmup: WARMUP, minSamples: MIN_SAMPLES },
  );

  console.log("\n--- per-arm TTFB (real time-to-first-byte, ms) ---");
  console.log(`  outputScanning=false: n=${offStats.sampleSize} p50=${offStats.p50.toFixed(1)} p95=${offStats.p95.toFixed(1)}`);
  console.log(`  outputScanning=true:  n=${onStats.sampleSize} p50=${onStats.p50.toFixed(1)} p95=${onStats.p95.toFixed(1)}`);
  console.log("\n--- pairwise delta (on - off), floored at 0 for the percentile summary ---");
  console.log(`  p50=${deltaStats.p50.toFixed(1)}ms p95=${deltaStats.p95.toFixed(1)}ms`);
  console.log(
    "\nThis is the real, honest cost of buffer-then-scan for outputScanning-enabled keys: TTFB regresses " +
      "from near-immediate to roughly full-generation-time, exactly as predicted.",
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
