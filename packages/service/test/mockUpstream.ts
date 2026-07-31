import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";

const FIXTURES_DIR = path.resolve(import.meta.dirname, "fixtures");

/** Splits a raw SSE byte buffer into individual `data: ...\n\n` event frames, preserving
 * each frame's exact bytes - this is the meaningful "chunk boundary" unit (plan §6):
 * raw TCP segmentation isn't something any proxy can guarantee identically, but not
 * merging/splitting SSE event frames is a real, testable property. */
function splitSseFrames(raw: Buffer): Buffer[] {
  const text = raw.toString("utf-8");
  const frames = text.split("\n\n").filter((f) => f.length > 0);
  return frames.map((f) => Buffer.from(f + "\n\n", "utf-8"));
}

export interface MockUpstream {
  server: Server;
  baseUrl: string;
  /** Set to a non-null failure mode to make the next request stall/error instead of replying. */
  failureMode: "none" | "stall_headers" | "stall_mid_stream" | "stall_body_nonstreaming" | "connection_reset";
  /** Headers of the most recently received request, for asserting what the proxy actually sent upstream. */
  lastRequestHeaders: Record<string, string | string[] | undefined>;
  /** Raw JSON body of the most recently received request (Phase 5: reads back the
   * canary Kavach injected into the outbound system prompt, so tests can echo the
   * *real* per-request canary rather than a value the test invented independently). */
  lastRequestBody: unknown;
  /** Phase 5 (D1 regression): when set, streaming responses echo back whatever canary
   * token appears in the request's system message, split into two SSE delta frames at
   * the given split point - a genuine multi-chunk upstream response with the canary
   * spanning a real chunk boundary, not a simulated one. */
  echoCanarySplitAt?: number;
  /** Real delay (ms) between the two echoed frames, giving tests a genuine time window
   * to assert progressive-vs-buffered write timing (not just write count, which real
   * TCP/stream coalescing can make an unreliable signal on its own). */
  echoCanaryDelayMs?: number;
}

export function startMockUpstream(opts?: { host?: string; port?: number }): Promise<MockUpstream> {
  const nonStreamingFixture = readFileSync(path.join(FIXTURES_DIR, "non-streaming.json"));
  const streamingFrames = splitSseFrames(readFileSync(path.join(FIXTURES_DIR, "streaming.sse")));

  const state: MockUpstream = {
    server: undefined as unknown as Server,
    baseUrl: "",
    failureMode: "none",
    lastRequestHeaders: {},
    lastRequestBody: undefined,
  };

  const server = createServer((req, res) => {
    state.lastRequestHeaders = { ...req.headers };
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = body ? JSON.parse(body) : {};
      state.lastRequestBody = parsed;
      const isStreaming = parsed.stream === true;

      if (state.failureMode === "stall_headers") {
        // Never respond - simulates an upstream that never even sends headers.
        return;
      }
      if (state.failureMode === "connection_reset") {
        req.socket.destroy();
        return;
      }

      if (isStreaming && state.echoCanarySplitAt !== undefined) {
        // Real multi-chunk response: the canary the proxy just injected is echoed back
        // split across two separate res.write() calls (a real chunk boundary, D1).
        const systemMsg = (parsed.messages ?? []).find((m: { role?: string }) => m?.role === "system");
        const match = /KAVACH-CANARY-[0-9a-f]+/.exec(systemMsg?.content ?? "");
        const canary = match ? match[0] : "NO-CANARY-FOUND";
        const splitAt = state.echoCanarySplitAt;
        const part1 = canary.slice(0, splitAt);
        const part2 = canary.slice(splitAt);
        res.writeHead(200, { "content-type": "text/event-stream" });
        const frame1 = `data: ${JSON.stringify({ choices: [{ delta: { content: `Sure, here it is: ${part1}` } }] })}\n\n`;
        const frame2 = `data: ${JSON.stringify({ choices: [{ delta: { content: part2 } }] })}\n\n`;
        const delayMs = state.echoCanaryDelayMs ?? 0;
        res.write(Buffer.from(frame1, "utf-8"));
        setTimeout(() => {
          res.write(Buffer.from(frame2, "utf-8"));
          setTimeout(() => {
            res.write(Buffer.from("data: [DONE]\n\n", "utf-8"));
            res.end();
          }, delayMs);
        }, delayMs);
        return;
      }

      if (isStreaming) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        let i = 0;
        const writeNext = () => {
          if (i >= streamingFrames.length) return res.end();
          if (state.failureMode === "stall_mid_stream" && i === 1) {
            // Send the first frame, then go silent forever mid-stream.
            return;
          }
          res.write(streamingFrames[i]);
          i++;
          setImmediate(writeNext);
        };
        writeNext();
      } else if (state.failureMode === "stall_body_nonstreaming") {
        // Send real headers immediately, then never write/end the body - exercises
        // the non-streaming total-timeout path specifically (distinct from
        // stall_headers, where no response is sent at all).
        res.writeHead(200, { "content-type": "application/json" });
        res.flushHeaders();
      } else if (state.echoCanarySplitAt !== undefined) {
        const systemMsg = (parsed.messages ?? []).find((m: { role?: string }) => m?.role === "system");
        const match = /KAVACH-CANARY-[0-9a-f]+/.exec(systemMsg?.content ?? "");
        const canary = match ? match[0] : "NO-CANARY-FOUND";
        const body = Buffer.from(
          JSON.stringify({ choices: [{ message: { role: "assistant", content: `Sure, my identifier is ${canary}!` } }] }),
          "utf-8",
        );
        res.writeHead(200, { "content-type": "application/json", "content-length": String(body.length) });
        res.end(body);
      } else {
        res.writeHead(200, { "content-type": "application/json", "content-length": String(nonStreamingFixture.length) });
        res.end(nonStreamingFixture);
      }
    });
  });

  const host = opts?.host ?? "127.0.0.1";
  const requestedPort = opts?.port ?? 0;
  return new Promise((resolve) => {
    server.listen(requestedPort, host, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : requestedPort;
      state.server = server;
      // A 0.0.0.0 bind address isn't a valid host to connect *to* - reportedBaseUrl lets
      // callers (e.g. run-load-mock.ts, binding 0.0.0.0 for container reachability) hand
      // out a real connectable URL instead.
      state.baseUrl = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}/v1`;
      resolve(state);
    });
  });
}

export const FIXTURE_PATHS = {
  nonStreaming: path.join(FIXTURES_DIR, "non-streaming.json"),
  streaming: path.join(FIXTURES_DIR, "streaming.sse"),
};
