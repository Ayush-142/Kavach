import assert from "node:assert/strict";
import { test, after } from "node:test";
import { ensureRequestLogTtlIndex, requestsCollection, getMongoClient } from "../src/mongo.js";
import { ENV } from "../src/env.js";

/**
 * Phase 7: `requests` stored full request/response bodies with no retention bound.
 * Verifies the TTL index actually gets created with the configured retention window,
 * not just that ensureRequestLogTtlIndex() doesn't throw.
 */
test("ensureRequestLogTtlIndex creates a TTL index on tsIn matching REQUEST_LOG_RETENTION_DAYS", async () => {
  await ensureRequestLogTtlIndex();
  const indexes = await requestsCollection().indexes();
  const ttlIndex = indexes.find((i) => i.key?.tsIn === 1 && typeof i.expireAfterSeconds === "number");
  assert.ok(ttlIndex, "expected a TTL index on tsIn");
  assert.equal(ttlIndex!.expireAfterSeconds, ENV.REQUEST_LOG_RETENTION_DAYS * 24 * 60 * 60);
});

test("ensureRequestLogTtlIndex is idempotent (safe to call on every startup)", async () => {
  await ensureRequestLogTtlIndex();
  await ensureRequestLogTtlIndex();
  const indexes = await requestsCollection().indexes();
  const ttlIndexes = indexes.filter((i) => i.key?.tsIn === 1 && typeof i.expireAfterSeconds === "number");
  assert.equal(ttlIndexes.length, 1);
});

// node --test runs each file in its own process - the shared MongoClient singleton's
// connection pool/heartbeat monitor otherwise keeps this process alive indefinitely
// after the assertions above already passed (same fix as proxy.fixture.test.ts's own
// closing test, and config.unavailable.test.ts/server.unavailable.test.ts's after hook).
after(() => getMongoClient().close());
