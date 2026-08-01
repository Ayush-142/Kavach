import assert from "node:assert/strict";
import { test, after } from "node:test";

/**
 * Deployment fault-injection Scenario C-3c: resolveKeyConfig must wrap a Mongo failure in
 * ConfigLookupUnavailableError rather than letting the driver error propagate
 * uncaught. Pointing MONGO_URI at an unreachable host *before* importing env.js
 * (which reads it once, at module load) exercises the real failure path without
 * needing to take a real Mongo instance down - node --test runs each file in its
 * own process, so this doesn't affect other test files' MONGO_URI.
 */
process.env.MONGO_URI = "mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=500";

const { resolveKeyConfig, ConfigLookupUnavailableError } = await import("../src/config.js");
const { getMongoClient } = await import("../src/mongo.js");

test("resolveKeyConfig throws ConfigLookupUnavailableError, not a raw driver error, when Mongo is unreachable", async () => {
  await assert.rejects(
    () => resolveKeyConfig(`kavach_${"a".repeat(48)}`),
    (err: unknown) => err instanceof ConfigLookupUnavailableError,
  );
});

// The unreachable-host MongoClient's background topology monitor keeps retrying (and
// keeping timers alive) indefinitely otherwise, which stops this test file's process
// from ever exiting even though the assertion above already passed.
after(() => getMongoClient().close());
