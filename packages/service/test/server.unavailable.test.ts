import assert from "node:assert/strict";
import { test, after } from "node:test";

/**
 * Deployment fault-injection Scenario C-3c, end-to-end through the route handler: a request that hits a
 * Mongo-unreachable config lookup must get a clean 503 kavach_unavailable, not
 * Fastify's default error body (which would echo the raw driver error message). Same
 * process-isolation reasoning as config.unavailable.test.ts for setting MONGO_URI
 * before import.
 */
process.env.MONGO_URI = "mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=500";

const { buildServer } = await import("../src/server.js");
const { getMongoClient } = await import("../src/mongo.js");

// See config.unavailable.test.ts - without this, the unreachable-host MongoClient's
// background topology monitor keeps this test file's process alive indefinitely.
after(() => getMongoClient().close());

test("POST /v1/chat/completions returns 503 kavach_unavailable when the config lookup can't reach Mongo", async () => {
  const app = buildServer();
  try {
    const response = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: "Bearer whatever-key", "content-type": "application/json" },
      payload: JSON.stringify({ model: "x", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(response.statusCode, 503);
    const body = JSON.parse(response.body) as { error: { type: string } };
    assert.equal(body.error.type, "kavach_unavailable");
  } finally {
    await app.close();
  }
});
