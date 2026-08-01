import { summarizeLatency } from "@kavach/eval-harness";

/**
 * Baseline overhead measurement (KAVACH_ARCHITECTURE.md §5 protocol / eval/BUDGETS.md's
 * passthrough-proxy bar): measures "added latency" as (proxied - direct), interleaved
 * on the same machine to cancel upstream jitter, for streaming and non-streaming
 * separately. Reports BOTH the pairwise-delta stats (the gating statistic against the
 * 5ms p95 bar) and each arm's own stats independently - never just one.
 *
 * Usage:
 *   npm run measure-latency -- --directUrl=http://localhost:11434/v1 --proxyUrl=http://localhost:8787 --apiKey=<kavach key> --model=llama3.2:1b --streaming=false
 *   npm run measure-latency -- ... --streaming=true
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
    directUrl: args.directUrl ?? "http://localhost:11434/v1",
    proxyUrl: args.proxyUrl ?? "http://localhost:8787",
    apiKey: args.apiKey ?? "unused",
    model: args.model ?? "llama3.2:1b",
    streaming: args.streaming === "true",
  };
}

async function timeNonStreaming(baseUrl: string, apiKey: string, model: string): Promise<number> {
  const start = performance.now();
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], max_tokens: 1, stream: false }),
  });
  await res.arrayBuffer(); // full completion
  return performance.now() - start;
}

async function timeStreamingTTFB(baseUrl: string, apiKey: string, model: string): Promise<number> {
  const start = performance.now();
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], max_tokens: 1, stream: true }),
  });
  const reader = res.body!.getReader();
  await reader.read(); // time-to-first-byte
  const ttfb = performance.now() - start;
  // Drain the rest so the connection closes cleanly; not counted in the metric.
  while (!(await reader.read()).done) {
    /* drain */
  }
  return ttfb;
}

async function main() {
  const { directUrl, proxyUrl, apiKey, model, streaming } = parseArgs();
  const timeFn = streaming ? timeStreamingTTFB : timeNonStreaming;
  const metricName = streaming ? "time-to-first-byte" : "time-to-completion";

  const directTimes: number[] = [];
  const proxiedTimes: number[] = [];
  const deltas: number[] = [];

  console.log(
    `=== Kavach passthrough-proxy latency measurement (${metricName}, streaming=${streaming}) ===\n` +
      `  protocol: warmup=${WARMUP} iterations discarded, minSamples=${MIN_SAMPLES} post-warmup, ` +
      `dev-machine (provisional, not canonical until re-measured on the deployment Azure VM)\n` +
      `  direct=${directUrl} proxy=${proxyUrl} model=${model}\n`,
  );

  for (let i = 0; i < TOTAL_ITERATIONS; i++) {
    // Interleaved: direct then proxied, back-to-back, to cancel upstream-side jitter.
    const direct = await timeFn(directUrl, apiKey, model);
    const proxied = await timeFn(proxyUrl, apiKey, model);
    directTimes.push(direct);
    proxiedTimes.push(proxied);
    deltas.push(proxied - direct);
    if ((i + 1) % 50 === 0) console.log(`  ... ${i + 1}/${TOTAL_ITERATIONS} iterations`);
  }

  const deltaStats = summarizeLatency(deltas, { warmup: WARMUP, minSamples: MIN_SAMPLES });
  const directStats = summarizeLatency(directTimes, { warmup: WARMUP, minSamples: MIN_SAMPLES });
  const proxiedStats = summarizeLatency(proxiedTimes, { warmup: WARMUP, minSamples: MIN_SAMPLES });

  const BAR_MS = 5;
  const pass = deltaStats.p95 <= BAR_MS;

  console.log(`\n  --- pairwise delta (proxied - direct) - GATING statistic vs the ${BAR_MS}ms p95 bar ---`);
  console.log(`  sampleSize=${deltaStats.sampleSize} p50=${deltaStats.p50.toFixed(3)}ms p95=${deltaStats.p95.toFixed(3)}ms`);
  console.log(`  RESULT: ${pass ? "PASS" : "FAIL"} (p95 ${deltaStats.p95.toFixed(3)}ms vs bar ${BAR_MS}ms)`);

  console.log(`\n  --- per-arm (independent, not gating) ---`);
  console.log(`  direct:  sampleSize=${directStats.sampleSize} p50=${directStats.p50.toFixed(3)}ms p95=${directStats.p95.toFixed(3)}ms`);
  console.log(`  proxied: sampleSize=${proxiedStats.sampleSize} p50=${proxiedStats.p50.toFixed(3)}ms p95=${proxiedStats.p95.toFixed(3)}ms`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
