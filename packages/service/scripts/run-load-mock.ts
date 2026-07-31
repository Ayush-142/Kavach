import { startMockUpstream } from "../test/mockUpstream.js";

/**
 * Phase 7 §3 (mem_limit sizing): a persistent mock upstream for the load test, so
 * measured memory reflects Kavach's own detection/buffering pipeline rather than real
 * upstream latency/quota. Binds 0.0.0.0 so other containers on the compose network can
 * reach it by service name - unlike run-stalling-mock.ts (loopback-only, for local
 * curl demos), this one is meant to run inside its own container.
 *
 * Usage: PORT=9099 node dist/scripts/run-load-mock.js
 */
async function main() {
  const port = Number(process.env.PORT ?? 9099);
  const mock = await startMockUpstream({ host: "0.0.0.0", port });
  mock.failureMode = "none";
  console.log(`mock upstream listening on 0.0.0.0:${port} (always returns the ~1-2KB canned fixture)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
