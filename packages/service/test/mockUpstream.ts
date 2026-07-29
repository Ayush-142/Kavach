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
}

export function startMockUpstream(): Promise<MockUpstream> {
  const nonStreamingFixture = readFileSync(path.join(FIXTURES_DIR, "non-streaming.json"));
  const streamingFrames = splitSseFrames(readFileSync(path.join(FIXTURES_DIR, "streaming.sse")));

  const state: MockUpstream = {
    server: undefined as unknown as Server,
    baseUrl: "",
    failureMode: "none",
    lastRequestHeaders: {},
  };

  const server = createServer((req, res) => {
    state.lastRequestHeaders = { ...req.headers };
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = body ? JSON.parse(body) : {};
      const isStreaming = parsed.stream === true;

      if (state.failureMode === "stall_headers") {
        // Never respond - simulates an upstream that never even sends headers.
        return;
      }
      if (state.failureMode === "connection_reset") {
        req.socket.destroy();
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
      } else {
        res.writeHead(200, { "content-type": "application/json", "content-length": String(nonStreamingFixture.length) });
        res.end(nonStreamingFixture);
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      state.server = server;
      state.baseUrl = `http://127.0.0.1:${port}/v1`;
      resolve(state);
    });
  });
}

export const FIXTURE_PATHS = {
  nonStreaming: path.join(FIXTURES_DIR, "non-streaming.json"),
  streaming: path.join(FIXTURES_DIR, "streaming.sse"),
};
