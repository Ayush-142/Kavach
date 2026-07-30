import type { FastifyReply, FastifyRequest } from "fastify";
import { ENV } from "./env.js";
import { extractResponseText, scanOutput, type OutputScanConfig, type OutputScanResult } from "./outputScan.js";

export interface UpstreamTarget {
  baseUrl: string; // e.g. "https://api.openai.com/v1" or "http://localhost:11434/v1"
  apiKey: string;
}

export type FailureReason = "headers_timeout" | "idle_timeout" | "total_timeout" | "connection_error";

export class UpstreamFailureError extends Error {
  constructor(public readonly reason: FailureReason) {
    super(`upstream failure: ${reason}`);
  }
}

export interface ForwardResult {
  responseBodyText: string; // decoded text, for redaction/logging only - never sent as-is
  upstreamLatencyMs: number;
  outputScan?: OutputScanResult;
  outputLatencyMs?: number;
}

function structuredErrorBody(reason: FailureReason): string {
  const messages: Record<FailureReason, string> = {
    headers_timeout: "Upstream did not respond in time.",
    idle_timeout: "Upstream stream stalled and was aborted.",
    total_timeout: "Upstream did not complete the response in time.",
    connection_error: "Could not reach upstream.",
  };
  return JSON.stringify({ error: { message: messages[reason], type: `kavach_${reason}` } });
}

function outputBlockedBody(): string {
  return JSON.stringify({ error: { message: "Response blocked by Kavach output scanning.", type: "kavach_output_blocked" } });
}

/**
 * Byte-faithful forwarding for POST /v1/chat/completions.
 *
 * Non-streaming: buffered fully before anything is written to the client. This is a
 * deliberate design choice, not an oversight - HTTP status/headers must be committed
 * before any body byte is sent, so a mid-body timeout can only produce a clean
 * structured JSON error if nothing has been written yet. Non-streaming chat
 * completions are small enough (a single JSON object) that full buffering is a
 * reasonable, bounded cost, unlike the streaming case below.
 *
 * Streaming: true incremental passthrough (never buffered), since that's the entire
 * point of streaming - **when `outputScan` is not provided**. An idle-timeout
 * mid-stream cannot un-send the already-committed 200 status, so failure there is
 * signaled via an embedded SSE error event followed by `[DONE]`, not a changed HTTP
 * status - documented as a v1 tradeoff.
 *
 * Phase 5: when `outputScan` IS provided (key has `outputScanning: true`), streaming
 * switches to buffer-then-scan (KAVACH_ARCHITECTURE.md §3.5) - real behavioral change,
 * scoped to that key only. See `forwardStreamingBuffered` below.
 */
export async function forwardChatCompletions(
  req: FastifyRequest,
  reply: FastifyReply,
  target: UpstreamTarget,
  opts?: { requestBodyOverride?: Buffer; outputScan?: OutputScanConfig },
): Promise<ForwardResult> {
  const rawBody = opts?.requestBodyOverride ?? (req as unknown as { rawBody: Buffer }).rawBody;
  const parsedBody = req.body as { stream?: boolean } | undefined;
  const isStreaming = parsedBody?.stream === true;
  const url = `${target.baseUrl.replace(/\/$/, "")}/chat/completions`;

  const headersController = new AbortController();
  const headersTimer = setTimeout(() => headersController.abort(), ENV.UPSTREAM_HEADERS_TIMEOUT_MS);

  const start = performance.now();
  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": (req.headers["content-type"] as string) ?? "application/json",
        authorization: `Bearer ${target.apiKey}`,
        "accept-encoding": "identity", // R3: avoid decompress/re-serve header mismatch
      },
      // Buffer satisfies BodyInit at runtime (it's a Uint8Array); TS's DOM-derived
      // fetch types don't include Buffer explicitly, hence the cast.
      body: rawBody as unknown as BodyInit,
      signal: headersController.signal,
    });
  } catch (err) {
    clearTimeout(headersTimer);
    const reason: FailureReason = headersController.signal.aborted ? "headers_timeout" : "connection_error";
    reply.raw.statusCode = 502;
    reply.raw.setHeader("content-type", "application/json");
    reply.raw.end(structuredErrorBody(reason));
    throw new UpstreamFailureError(reason);
  }
  clearTimeout(headersTimer);

  if (!upstreamResponse.body) {
    reply.raw.statusCode = upstreamResponse.status;
    reply.raw.end();
    return { responseBodyText: "", upstreamLatencyMs: performance.now() - start };
  }

  if (isStreaming) {
    if (opts?.outputScan) {
      return forwardStreamingBuffered(upstreamResponse, reply, start, opts.outputScan);
    }
    return forwardStreaming(upstreamResponse, reply, start);
  }
  return forwardBuffered(upstreamResponse, reply, start, opts?.outputScan);
}

async function forwardStreaming(
  upstreamResponse: Response,
  reply: FastifyReply,
  start: number,
): Promise<ForwardResult> {
  reply.raw.statusCode = upstreamResponse.status;
  const contentType = upstreamResponse.headers.get("content-type");
  if (contentType) reply.raw.setHeader("content-type", contentType);
  reply.raw.flushHeaders?.();

  const decoder = new TextDecoder();
  let accumulatedText = "";
  const reader = upstreamResponse.body!.getReader();

  let idleTimer: NodeJS.Timeout;
  let failure: FailureReason | null = null;
  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      failure = "idle_timeout";
      reader.cancel().catch(() => {});
    }, ENV.UPSTREAM_STREAM_IDLE_TIMEOUT_MS);
  };
  resetIdle();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      resetIdle();
      reply.raw.write(value);
      accumulatedText += decoder.decode(value, { stream: true });
    }
  } catch {
    failure = failure ?? "connection_error";
  } finally {
    clearTimeout(idleTimer!);
  }

  if (failure) {
    reply.raw.write(`data: ${structuredErrorBody(failure)}\n\n`);
    reply.raw.write("data: [DONE]\n\n");
  }
  reply.raw.end();

  return { responseBodyText: accumulatedText, upstreamLatencyMs: performance.now() - start };
}

/**
 * Phase 5 buffer-then-scan streaming mode (§3.5, §2 of the Phase 5 plan). Never writes
 * to `reply.raw` until the full response is assembled and scanned - this is what
 * guarantees, by construction, that a canary spanning a chunk boundary is caught before
 * any byte reaches the client (D1). N1: the idle-timeout machinery is identical to
 * `forwardStreaming`'s - accumulating instead of writing does not exempt this path from
 * the same stall protection; a naive accumulate-forever loop would be the regression.
 */
async function forwardStreamingBuffered(
  upstreamResponse: Response,
  reply: FastifyReply,
  start: number,
  outputScan: OutputScanConfig,
): Promise<ForwardResult> {
  const decoder = new TextDecoder();
  let accumulatedText = "";
  const rawChunks: Buffer[] = [];
  const reader = upstreamResponse.body!.getReader();

  let idleTimer: NodeJS.Timeout;
  let failure: FailureReason | null = null;
  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      failure = "idle_timeout";
      reader.cancel().catch(() => {});
    }, ENV.UPSTREAM_STREAM_IDLE_TIMEOUT_MS);
  };
  resetIdle();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      resetIdle();
      rawChunks.push(Buffer.from(value));
      accumulatedText += decoder.decode(value, { stream: true });
    }
  } catch {
    failure = failure ?? "connection_error";
  } finally {
    clearTimeout(idleTimer!);
  }

  reply.raw.statusCode = upstreamResponse.status;
  const contentType = upstreamResponse.headers.get("content-type");
  if (contentType) reply.raw.setHeader("content-type", contentType);
  reply.raw.flushHeaders?.();

  if (failure) {
    // Same idle/connection-failure path as live streaming (N1) - nothing was written
    // yet, but the SSE-error-then-[DONE] shape is kept identical for client parsers
    // that only understand that framing on this content-type.
    reply.raw.write(`data: ${structuredErrorBody(failure)}\n\n`);
    reply.raw.write("data: [DONE]\n\n");
    reply.raw.end();
    return { responseBodyText: accumulatedText, upstreamLatencyMs: performance.now() - start };
  }

  const outputStart = performance.now();
  const responseText = extractResponseText(accumulatedText, true);
  const scanResult = await scanOutput(responseText, outputScan);
  const outputLatencyMs = performance.now() - outputStart;

  if (scanResult.blocked) {
    reply.raw.write(`data: ${outputBlockedBody()}\n\n`);
    reply.raw.write("data: [DONE]\n\n");
  } else {
    reply.raw.write(Buffer.concat(rawChunks));
  }
  reply.raw.end();

  return { responseBodyText: accumulatedText, upstreamLatencyMs: performance.now() - start, outputScan: scanResult, outputLatencyMs };
}

async function forwardBuffered(
  upstreamResponse: Response,
  reply: FastifyReply,
  start: number,
  outputScan?: OutputScanConfig,
): Promise<ForwardResult> {
  const totalController = new AbortController();
  const totalTimer = setTimeout(() => {
    totalController.abort();
  }, ENV.UPSTREAM_NONSTREAM_TOTAL_TIMEOUT_MS);

  const chunks: Buffer[] = [];
  const reader = upstreamResponse.body!.getReader();
  let failure: FailureReason | null = null;

  try {
    while (true) {
      const readPromise = reader.read();
      const result = await Promise.race([
        readPromise,
        new Promise<never>((_, reject) => {
          totalController.signal.addEventListener("abort", () => reject(new Error("total_timeout")));
        }),
      ]);
      if (result.done) break;
      chunks.push(Buffer.from(result.value));
    }
  } catch {
    failure = "total_timeout";
    reader.cancel().catch(() => {});
  } finally {
    clearTimeout(totalTimer);
  }

  if (failure) {
    reply.raw.statusCode = 504;
    reply.raw.setHeader("content-type", "application/json");
    reply.raw.end(structuredErrorBody(failure));
    return { responseBodyText: "", upstreamLatencyMs: performance.now() - start };
  }

  const bodyBuffer = Buffer.concat(chunks);
  const responseBodyText = bodyBuffer.toString("utf-8");

  let scanResult: OutputScanResult | undefined;
  let outputLatencyMs: number | undefined;
  let outBuffer = bodyBuffer;
  let statusCode = upstreamResponse.status;

  if (outputScan) {
    const outputStart = performance.now();
    const responseText = extractResponseText(responseBodyText, false);
    scanResult = await scanOutput(responseText, outputScan);
    outputLatencyMs = performance.now() - outputStart;
    if (scanResult.blocked) {
      outBuffer = Buffer.from(outputBlockedBody(), "utf-8");
      statusCode = 400;
    }
  }

  reply.raw.statusCode = statusCode;
  const contentType = scanResult?.blocked ? "application/json" : upstreamResponse.headers.get("content-type");
  if (contentType) reply.raw.setHeader("content-type", contentType);
  reply.raw.setHeader("content-length", String(outBuffer.length));
  reply.raw.end(outBuffer);

  return { responseBodyText, upstreamLatencyMs: performance.now() - start, outputScan: scanResult, outputLatencyMs };
}
