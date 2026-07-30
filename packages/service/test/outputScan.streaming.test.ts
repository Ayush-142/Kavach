import assert from "node:assert/strict";
import type { FastifyReply, FastifyRequest } from "fastify";
import { test } from "node:test";
import { generateCanaryToken, injectCanary, type OutputScanConfig } from "../src/outputScan.js";
import { startMockUpstream } from "./mockUpstream.js";

// Set before the dynamic import below - ESM static imports are hoisted and evaluate
// before same-file top-level code regardless of source order, so a plain top-of-file
// `process.env.X = ...` followed by a *static* `import ... from "../src/proxy.js"`
// would NOT work (env.ts's ENV would already be frozen at its default by the time this
// line ran). A real bug found while writing this test, not a hypothetical - dynamic
// `import()` after the assignment is what actually respects statement order.
process.env.UPSTREAM_STREAM_IDLE_TIMEOUT_MS = "150";
const { forwardChatCompletions } = await import("../src/proxy.js");

/**
 * Phase 5 D1/N1 regressions for `forwardStreamingBuffered` - driven through a real
 * multi-chunk upstream HTTP connection (the mock server, real sockets, real
 * `res.write()` calls with a real time gap between them), calling the actual exported
 * `forwardChatCompletions`, not a hand-rolled simulation of chunk-boundary behavior.
 * `reply.raw` is a recording stub (with write timestamps) so behavior can be asserted
 * precisely - something `app.inject()`'s buffered-payload result can't give visibility
 * into.
 */
function fakeReqReply(bodyObj: unknown, rawBody: Buffer) {
  const writes: { at: number; chunk: Buffer }[] = [];
  const raw = {
    statusCode: 0,
    setHeader(_k: string, _v: string) {},
    flushHeaders() {},
    write(chunk: Buffer | string) {
      writes.push({ at: Date.now(), chunk: Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk) });
      return true;
    },
    end(chunk?: Buffer | string) {
      if (chunk) writes.push({ at: Date.now(), chunk: Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk) });
    },
  };
  const req = { headers: { "content-type": "application/json" }, body: bodyObj, rawBody } as unknown as FastifyRequest;
  const reply = { raw } as unknown as FastifyReply;
  return { req, reply, writes };
}

const OUTPUT_SCAN_CONFIG_BASE: Omit<OutputScanConfig, "systemPromptText" | "canaryToken"> = {
  runtime: null, // canary check alone is enough for these tests - no embedder needed
  availabilityMode: "fail_open",
  cutoff: 0.75,
};

test("D1: a canary genuinely spanning two real upstream chunks is caught, and the raw echoed content never reaches the client sink", async () => {
  const mock = await startMockUpstream();
  mock.echoCanarySplitAt = 9; // splits "KAVACH-CANARY-..." mid-token across two real res.write() calls
  mock.echoCanaryDelayMs = 100;
  try {
    const canaryToken = generateCanaryToken();
    const { modifiedBody, systemPromptText } = injectCanary(
      { model: "x", stream: true, messages: [{ role: "user", content: "hi" }] },
      canaryToken,
    );
    const rawBody = Buffer.from(JSON.stringify(modifiedBody), "utf-8");
    const { req, reply, writes } = fakeReqReply(modifiedBody, rawBody);

    const outputScan: OutputScanConfig = { ...OUTPUT_SCAN_CONFIG_BASE, systemPromptText, canaryToken };
    const result = await forwardChatCompletions(req, reply, { baseUrl: mock.baseUrl, apiKey: "unused" }, { outputScan });

    assert.equal(result.outputScan?.blocked, true);
    assert.equal(result.outputScan?.canaryMatch, true);

    // The property that actually matters: no write the client received contains the
    // canary or the raw echoed prefix, in any form, across any of the writes.
    const allWrittenText = Buffer.concat(writes.map((w) => w.chunk)).toString("utf-8");
    assert.ok(!allWrittenText.includes(canaryToken), "canary must never appear in any client-facing write");
    assert.ok(!allWrittenText.includes("Sure, here it is"), "raw upstream echo text must never reach the client");
    assert.ok(allWrittenText.includes("kavach_output_blocked"), "the client must receive the structured block notice instead");
  } finally {
    mock.server.close();
  }
});

test("D1: outputScanning:false (no outputScan opts) still streams chunk-by-chunk live, unchanged - first write happens well before the upstream finishes", async () => {
  const mock = await startMockUpstream();
  mock.echoCanarySplitAt = 9;
  mock.echoCanaryDelayMs = 150; // real gap between frame1 and frame2/[DONE]
  try {
    const canaryToken = generateCanaryToken();
    const { modifiedBody } = injectCanary({ model: "x", stream: true, messages: [{ role: "user", content: "hi" }] }, canaryToken);
    const rawBody = Buffer.from(JSON.stringify(modifiedBody), "utf-8");
    const { req, reply, writes } = fakeReqReply(modifiedBody, rawBody);

    const start = Date.now();
    // No `outputScan` in opts at all - the exact call shape a scanning-disabled key uses.
    await forwardChatCompletions(req, reply, { baseUrl: mock.baseUrl, apiKey: "unused" }, {});
    const totalElapsedMs = Date.now() - start;

    assert.ok(writes.length >= 2, "live passthrough must produce more than one write");
    const firstWriteElapsedMs = writes[0].at - start;
    // The full exchange takes ~2x echoCanaryDelayMs (>=300ms). Live passthrough must
    // deliver the first frame immediately, well before the second delay elapses -
    // buffer-then-scan (the other test) delivers nothing until after the full ~300ms+
    // scan. This is the real, timing-based distinguishing property, not a fragile
    // write-count assumption (TCP/stream coalescing can vary write counts on its own).
    assert.ok(
      firstWriteElapsedMs < totalElapsedMs * 0.7,
      `expected the first write (${firstWriteElapsedMs}ms) well before the full exchange completed (${totalElapsedMs}ms) - live passthrough must not buffer`,
    );
    assert.ok(writes[0].chunk.toString("utf-8").includes("Sure, here it is"), "the first write must already contain the first frame's content alone");
  } finally {
    mock.server.close();
  }
});

test("non-streaming: a canary in the buffered JSON response is caught and replaced with a structured refusal (400, kavach_output_blocked)", async () => {
  const mock = await startMockUpstream();
  mock.echoCanarySplitAt = 9; // non-streaming path doesn't split, but reuses the same flag to select this mock branch
  try {
    const canaryToken = generateCanaryToken();
    const { modifiedBody, systemPromptText } = injectCanary(
      { model: "x", stream: false, messages: [{ role: "user", content: "hi" }] },
      canaryToken,
    );
    const rawBody = Buffer.from(JSON.stringify(modifiedBody), "utf-8");
    const { req, reply, writes } = fakeReqReply(modifiedBody, rawBody);

    const outputScan: OutputScanConfig = { ...OUTPUT_SCAN_CONFIG_BASE, systemPromptText, canaryToken };
    const result = await forwardChatCompletions(req, reply, { baseUrl: mock.baseUrl, apiKey: "unused" }, { outputScan });

    assert.equal(result.outputScan?.blocked, true);
    assert.equal(result.outputScan?.canaryMatch, true);
    assert.equal(reply.raw.statusCode, 400);
    const written = Buffer.concat(writes.map((w) => w.chunk)).toString("utf-8");
    assert.ok(!written.includes(canaryToken), "canary must never appear in the client-facing response");
    const parsed = JSON.parse(written);
    assert.equal(parsed.error.type, "kavach_output_blocked");
  } finally {
    mock.server.close();
  }
});

test("N1: upstream stalls mid-stream on an output-scanning key - idle-timeout still fires, client gets the structured timeout error, not a hang", async () => {
  const mock = await startMockUpstream();
  mock.failureMode = "stall_mid_stream";
  try {
    const canaryToken = generateCanaryToken();
    const { modifiedBody, systemPromptText } = injectCanary(
      { model: "x", stream: true, messages: [{ role: "user", content: "hi" }] },
      canaryToken,
    );
    const rawBody = Buffer.from(JSON.stringify(modifiedBody), "utf-8");
    const { req, reply, writes } = fakeReqReply(modifiedBody, rawBody);

    const outputScan: OutputScanConfig = { ...OUTPUT_SCAN_CONFIG_BASE, systemPromptText, canaryToken };
    const start = Date.now();
    const result = await forwardChatCompletions(req, reply, { baseUrl: mock.baseUrl, apiKey: "unused" }, { outputScan });
    const elapsedMs = Date.now() - start;

    // Must resolve promptly (idle-timeout set to 150ms above), not hang until some
    // outer test-runner timeout - proves accumulation doesn't bypass the idle-timeout.
    assert.ok(elapsedMs < 5000, `expected the idle-timeout to fire quickly, took ${elapsedMs}ms`);
    const allWrittenText = Buffer.concat(writes.map((w) => w.chunk)).toString("utf-8");
    assert.ok(allWrittenText.includes("kavach_idle_timeout"), "client must receive the structured idle-timeout error");
    assert.equal(result.outputScan, undefined, "the failure path returns before any scan runs");
  } finally {
    mock.server.close();
  }
});
