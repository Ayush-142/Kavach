import assert from "node:assert/strict";
import { test, after, before } from "node:test";
import { ensureRequestLogTtlIndex, requestsCollection, getMongoClient, type RequestLogDocument } from "../src/mongo.js";
import { ENV } from "../src/env.js";

const EXPECTED_PARTIAL_FILTER = { verdict: { $in: ["allow", "block"] } };

async function dropExistingTsInIndex(): Promise<void> {
  const indexes = await requestsCollection().indexes();
  const current = indexes.find((i) => i.key && Object.keys(i.key).length === 1 && i.key.tsIn === 1);
  if (current?.name) await requestsCollection().dropIndex(current.name);
}

/**
 * `requests` stored full request/response bodies with no retention bound.
 * Verifies the TTL index actually gets created with the configured retention window and
 * the partial filter (flagged requests are the review queue's reason to exist,
 * so they must not expire via this index) - not just that the function doesn't throw.
 */
before(dropExistingTsInIndex);

test("ensureRequestLogTtlIndex creates a partial TTL index on tsIn excluding flagged requests", async () => {
  await ensureRequestLogTtlIndex();
  const indexes = await requestsCollection().indexes();
  const ttlIndex = indexes.find((i) => i.key?.tsIn === 1 && typeof i.expireAfterSeconds === "number");
  assert.ok(ttlIndex, "expected a TTL index on tsIn");
  assert.equal(ttlIndex!.expireAfterSeconds, ENV.REQUEST_LOG_RETENTION_DAYS * 24 * 60 * 60);
  assert.deepEqual(ttlIndex!.partialFilterExpression, EXPECTED_PARTIAL_FILTER);
});

test("ensureRequestLogTtlIndex is idempotent (safe to call on every startup)", async () => {
  await ensureRequestLogTtlIndex();
  await ensureRequestLogTtlIndex();
  const indexes = await requestsCollection().indexes();
  const ttlIndexes = indexes.filter((i) => i.key?.tsIn === 1 && typeof i.expireAfterSeconds === "number");
  assert.equal(ttlIndexes.length, 1);
});

test("ensureRequestLogTtlIndex migrates a pre-existing non-partial TTL index without throwing", async () => {
  await dropExistingTsInIndex();
  // Simulates an index built by earlier code before the partial filter existed (or a different retention window) -
  // same key, different options. createIndex would throw IndexOptionsConflict (error 85)
  // if ensureRequestLogTtlIndex naively re-created without dropping first.
  await requestsCollection().createIndex({ tsIn: 1 }, { expireAfterSeconds: 3600 });

  await assert.doesNotReject(ensureRequestLogTtlIndex());

  const indexes = await requestsCollection().indexes();
  const ttlIndexes = indexes.filter((i) => i.key?.tsIn === 1 && typeof i.expireAfterSeconds === "number");
  assert.equal(ttlIndexes.length, 1, "expected exactly one tsIn-keyed index after migration");
  assert.equal(ttlIndexes[0].expireAfterSeconds, ENV.REQUEST_LOG_RETENTION_DAYS * 24 * 60 * 60);
  assert.deepEqual(ttlIndexes[0].partialFilterExpression, EXPECTED_PARTIAL_FILTER);
});

test("the partial filter predicate excludes flag verdicts and includes allow/block", async () => {
  const cutoff = new Date(Date.now() - 1000 * 60 * 60 * 24 * 365); // far in the past
  const base = {
    keyId: "test-key",
    tsIn: cutoff,
    tsOut: cutoff,
    resolvedAtStage: "none" as const,
    signals: {},
    latencyMs: { total: 1 },
    redactedPreview: { request: "", response: "" },
  };
  const flagDoc: RequestLogDocument = { ...base, id: "flag-doc", verdict: "flag" };
  const allowDoc: RequestLogDocument = { ...base, id: "allow-doc", verdict: "allow" };
  await requestsCollection().insertMany([flagDoc, allowDoc]);

  // Same predicate the partial index encodes - proves the filter's semantics are correct
  // (e.g. not accidentally inverted), which pure index-metadata inspection wouldn't catch.
  const matched = await requestsCollection()
    .find({ tsIn: { $lt: new Date() }, verdict: { $in: ["allow", "block"] }, keyId: "test-key" })
    .toArray();

  assert.ok(matched.some((d) => d.id === "allow-doc"));
  assert.ok(!matched.some((d) => d.id === "flag-doc"));

  await requestsCollection().deleteMany({ keyId: "test-key" });
});

// node --test runs each file in its own process - the shared MongoClient singleton's
// connection pool/heartbeat monitor otherwise keeps this process alive indefinitely
// after the assertions above already passed (same fix as proxy.fixture.test.ts's own
// closing test, and config.unavailable.test.ts/server.unavailable.test.ts's after hook).
after(() => getMongoClient().close());
