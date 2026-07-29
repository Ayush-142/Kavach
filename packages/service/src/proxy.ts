import type { FastifyReply, FastifyRequest } from "fastify";
import { ENV } from "./env.js";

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
 * point of streaming. An idle-timeout mid-stream cannot un-send the already-committed
 * 200 status, so failure there is signaled via an embedded SSE error event followed by
 * `[DONE]`, not a changed HTTP status - documented as a v1 tradeoff.
 */
export async function forwardChatCompletions(
  req: FastifyRequest,
  reply: FastifyReply,
  target: UpstreamTarget,
): Promise<ForwardResult> {
  const rawBody = (req as unknown as { rawBody: Buffer }).rawBody;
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
    return forwardStreaming(upstreamResponse, reply, start);
  }
  return forwardBuffered(upstreamResponse, reply, start);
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

async function forwardBuffered(
  upstreamResponse: Response,
  reply: FastifyReply,
  start: number,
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
  reply.raw.statusCode = upstreamResponse.status;
  const contentType = upstreamResponse.headers.get("content-type");
  if (contentType) reply.raw.setHeader("content-type", contentType);
  reply.raw.setHeader("content-length", String(bodyBuffer.length));
  reply.raw.end(bodyBuffer);

  return { responseBodyText: bodyBuffer.toString("utf-8"), upstreamLatencyMs: performance.now() - start };
}
