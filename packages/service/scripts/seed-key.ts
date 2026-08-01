import { randomBytes } from "node:crypto";
import { hashApiKey } from "../src/config.js";
import { keysCollection } from "../src/mongo.js";

/**
 * The passthrough proxy has no management UI (that's the dashboard/admin API's job).
 * Seeds one key document for the demo, printing the raw key exactly once - it is never
 * persisted or logged in plaintext.
 *
 * Usage: npm run seed-key -- --upstreamBaseUrl=http://localhost:11434/v1 --upstreamKeyRef=OLLAMA_DUMMY_KEY
 *   --sensitivity=strict|balanced|permissive (default balanced)
 *   --detectionEnabled=false  (seed a pure-passthrough key so the passthrough-proxy
 *     "overhead of nothing" baseline stays independently re-measurable)
 *   --availabilityMode=fail_open|fail_closed (default fail_open - needed during
 *     deployment to seed a fail_closed key for the availability-policy fault-injection
 *     scenarios, previously only reachable by hand-editing Mongo)
 *   --label=<name> (optional: human-readable name shown in the dashboard; omitted
 *     means the field is absent, same convention as the other optional fields)
 */
async function main() {
  const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v];
    }),
  );

  const upstreamBaseUrl = args.upstreamBaseUrl ?? "http://localhost:11434/v1";
  const upstreamKeyRef = args.upstreamKeyRef ?? "OLLAMA_DUMMY_KEY";
  const sensitivity = (args.sensitivity ?? "balanced") as "strict" | "balanced" | "permissive";
  const detectionEnabled = args.detectionEnabled !== "false"; // default true
  const outputScanning = args.outputScanning === "true"; // default false (D2: opt-in)
  const availabilityMode = (args.availabilityMode ?? "fail_open") as "fail_open" | "fail_closed";
  if (availabilityMode !== "fail_open" && availabilityMode !== "fail_closed") {
    throw new Error(`--availabilityMode must be 'fail_open' or 'fail_closed', got '${availabilityMode}'`);
  }
  const label = args.label as string | undefined;

  const rawKey = `kavach_${randomBytes(24).toString("hex")}`;
  const apiKeyHash = hashApiKey(rawKey);

  await keysCollection().insertOne({
    apiKeyHash,
    sensitivity,
    availabilityMode,
    outputScanning,
    upstreamBaseUrl,
    upstreamKeyRef,
    detectionEnabled,
    ...(label ? { label } : {}),
  });

  console.log("=== Kavach demo key seeded ===");
  console.log(`  label:           ${label ?? "(none)"}`);
  console.log(`  upstreamBaseUrl: ${upstreamBaseUrl}`);
  console.log(`  upstreamKeyRef:  ${upstreamKeyRef}`);
  console.log(`  sensitivity:     ${sensitivity}`);
  console.log(`  detectionEnabled: ${detectionEnabled}`);
  console.log(`  outputScanning:  ${outputScanning}`);
  console.log(`  availabilityMode: ${availabilityMode}`);
  console.log(`  apiKeyHash (stored): ${apiKeyHash}`);
  console.log(`  RAW KEY (shown once, use as 'Authorization: Bearer <this>'): ${rawKey}`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
