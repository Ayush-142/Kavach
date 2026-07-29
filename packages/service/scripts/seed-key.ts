import { randomBytes } from "node:crypto";
import { hashApiKey } from "../src/config.js";
import { keysCollection } from "../src/mongo.js";

/**
 * Phase 1 has no management UI (Phase 6). Seeds one key document for the demo,
 * printing the raw key exactly once - it is never persisted or logged in plaintext.
 *
 * Usage: npm run seed-key -- --upstreamBaseUrl=http://localhost:11434/v1 --upstreamKeyRef=OLLAMA_DUMMY_KEY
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

  const rawKey = `kavach_${randomBytes(24).toString("hex")}`;
  const apiKeyHash = hashApiKey(rawKey);

  await keysCollection().insertOne({
    apiKeyHash,
    sensitivity: "balanced",
    availabilityMode: "fail_open",
    outputScanning: false,
    upstreamBaseUrl,
    upstreamKeyRef,
  });

  console.log("=== Kavach demo key seeded ===");
  console.log(`  upstreamBaseUrl: ${upstreamBaseUrl}`);
  console.log(`  upstreamKeyRef:  ${upstreamKeyRef}`);
  console.log(`  apiKeyHash (stored): ${apiKeyHash}`);
  console.log(`  RAW KEY (shown once, use as 'Authorization: Bearer <this>'): ${rawKey}`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
