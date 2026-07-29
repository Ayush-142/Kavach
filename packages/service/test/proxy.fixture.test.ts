import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { buildServer } from "../src/server.js";
import { hashApiKey } from "../src/config.js";
import { keysCollection, getMongoClient } from "../src/mongo.js";
import { startMockUpstream, FIXTURE_PATHS, type MockUpstream } from "./mockUpstream.js";

/**
 * Deterministic fixture-replay byte-fidelity tests (KAVACH_ARCHITECTURE.md §9 / plan §6).
 * No network, no real LLM - the mock upstream replays pre-recorded fixture bytes, and
 * every assertion compares RAW BYTES, never parsed-and-reserialized JSON (a held
 * requirement from the Phase 1 review: reserializing would hide framing drift that
 * breaks real clients).
 *
 * Requires a local Mongo reachable at MONGO_URI (docker compose up mongo) - this is a
 * real dependency lookup through the real config path, not a stubbed-out shortcut.
 */

const TEST_ENV_REF = "KAVACH_TEST_UPSTREAM_KEY";
process.env[TEST_ENV_REF] = "unused-mock-key";

async function seedTestKey(mock: MockUpstream): Promise<string> {
  const rawKey = `test_${Math.random().toString(36).slice(2)}`;
  await keysCollection().insertOne({
    apiKeyHash: hashApiKey(rawKey),
    sensitivity: "balanced",
    availabilityMode: "fail_open",
    outputScanning: false,
    upstreamBaseUrl: mock.baseUrl,
    upstreamKeyRef: TEST_ENV_REF,
  });
  return rawKey;
}

test("fixture-replay: non-streaming response is byte-identical to the recorded fixture", async () => {
  const mock = await startMockUpstream();
  const app = buildServer();
  const rawKey = await seedTestKey(mock);

  try {
    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${rawKey}`, "content-type": "application/json" },
      payload: JSON.stringify({ model: "x", stream: false, messages: [{ role: "user", content: "hi" }] }),
    });

    const expectedBytes = readFileSync(FIXTURE_PATHS.nonStreaming);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.rawPayload, expectedBytes, "response body must be byte-identical to the fixture");
  } finally {
    await app.close();
    mock.server.close();
  }
});

test("fixture-replay: streaming response preserves SSE framing byte-for-byte, including [DONE]", async () => {
  const mock = await startMockUpstream();
  const app = buildServer();
  const rawKey = await seedTestKey(mock);

  try {
    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${rawKey}`, "content-type": "application/json" },
      payload: JSON.stringify({ model: "x", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });

    const expectedBytes = readFileSync(FIXTURE_PATHS.streaming);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.rawPayload, expectedBytes, "streamed bytes must be byte-identical to the fixture, including data: framing and [DONE]");

    // Explicitly verify event-boundary fidelity, not just overall byte-identity -
    // the proxy must not have merged or split any `data: ...\n\n` frame.
    const gotFrames = response.rawPayload.toString("utf-8").split("\n\n").filter((f) => f.length > 0);
    const expectedFrames = expectedBytes.toString("utf-8").split("\n\n").filter((f) => f.length > 0);
    assert.equal(gotFrames.length, expectedFrames.length);
    assert.deepEqual(gotFrames, expectedFrames);
  } finally {
    await app.close();
    mock.server.close();
  }
});

test("fixture-replay: content-type is forwarded unchanged (R3 header faithfulness)", async () => {
  const mock = await startMockUpstream();
  const app = buildServer();
  const rawKey = await seedTestKey(mock);

  try {
    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${rawKey}`, "content-type": "application/json" },
      payload: JSON.stringify({ model: "x", stream: false, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(response.headers["content-type"], "application/json");
  } finally {
    await app.close();
    mock.server.close();
  }
});

test("fixture-replay: proxy requests upstream with accept-encoding: identity (R3)", async () => {
  const mock = await startMockUpstream();
  const app = buildServer();
  const rawKey = await seedTestKey(mock);

  try {
    await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${rawKey}`, "content-type": "application/json" },
      payload: JSON.stringify({ model: "x", stream: false, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(mock.lastRequestHeaders["accept-encoding"], "identity");
  } finally {
    await app.close();
    mock.server.close();
  }
});

test("fixture-replay: after all tests, close the shared Mongo client", async () => {
  await getMongoClient().close();
});
