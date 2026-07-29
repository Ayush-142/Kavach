/**
 * Standalone runner: starts the mock upstream in a given stall mode and prints its
 * address, for live curl-based failure-honesty/timeout demonstrations against the
 * real running Kavach server (as opposed to the automated in-process fixture tests).
 *
 * Usage: node dist/scripts/run-stalling-mock.js --mode=stall_headers
 */
import { startMockUpstream } from "../test/mockUpstream.js";

async function main() {
  const mode = (process.argv.find((a) => a.startsWith("--mode="))?.split("=")[1] ?? "none") as
    | "none"
    | "stall_headers"
    | "stall_mid_stream"
    | "connection_reset";
  const mock = await startMockUpstream();
  mock.failureMode = mode;
  console.log(`MOCK_UPSTREAM_URL=${mock.baseUrl}`);
  console.log(`MOCK_FAILURE_MODE=${mode}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
