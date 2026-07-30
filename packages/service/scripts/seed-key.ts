import { randomBytes } from "node:crypto";
import { hashApiKey } from "../src/config.js";
import { keysCollection } from "../src/mongo.js";

/**
 * Phase 1 has no management UI (Phase 6). Seeds one key document for the demo,
 * printing the raw key exactly once - it is never persisted or logged in plaintext.
 *
 * Usage: npm run seed-key -- --upstreamBaseUrl=http://localhost:11434/v1 --upstreamKeyRef=OLLAMA_DUMMY_KEY
 *   --sensitivity=strict|balanced|permissive (default balanced)
 *   --detectionEnabled=false  (Phase 2, plan P5: seed a pure-passthrough key so the
 *     Phase 1 "overhead of nothing" baseline stays independently re-measurable)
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

  const rawKey = `kavach_${randomBytes(24).toString("hex")}`;
  const apiKeyHash = hashApiKey(rawKey);

  await keysCollection().insertOne({
    apiKeyHash,
    sensitivity,
    availabilityMode: "fail_open",
    outputScanning,
    upstreamBaseUrl,
    upstreamKeyRef,
    detectionEnabled,
  });

  console.log("=== Kavach demo key seeded ===");
  console.log(`  upstreamBaseUrl: ${upstreamBaseUrl}`);
  console.log(`  upstreamKeyRef:  ${upstreamKeyRef}`);
  console.log(`  sensitivity:     ${sensitivity}`);
  console.log(`  detectionEnabled: ${detectionEnabled}`);
  console.log(`  outputScanning:  ${outputScanning}`);
  console.log(`  apiKeyHash (stored): ${apiKeyHash}`);
  console.log(`  RAW KEY (shown once, use as 'Authorization: Bearer <this>'): ${rawKey}`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
