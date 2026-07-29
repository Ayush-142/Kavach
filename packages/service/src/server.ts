import Fastify, { type FastifyInstance } from "fastify";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { ENV } from "./env.js";
import { resolveKeyConfig, resolveUpstreamKey, UpstreamCredentialMissingError } from "./config.js";
import { forwardChatCompletions, UpstreamFailureError } from "./proxy.js";
import { logRequest, type LogRequestInput } from "./logging.js";
import { pingMongo } from "./mongo.js";
import { pingRedis } from "./redis.js";
import { extractUserMessageTexts, runStage1Cascade } from "./cascade.js";

export function buildServer(): FastifyInstance {
  const app = Fastify({
    bodyLimit: ENV.BODY_LIMIT_BYTES, // R3: deliberate limit for real LLM payloads
  });

  // Capture the exact raw request bytes (for byte-faithful forwarding) while still
  // parsing JSON for our own logic (stream flag, logging preview).
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (req, body, done) => {
    (req as unknown as { rawBody: Buffer }).rawBody = body as Buffer;
    try {
      const json = (body as Buffer).length > 0 ? JSON.parse((body as Buffer).toString("utf-8")) : {};
      done(null, json);
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  app.get("/health", async (_req, reply) => {
    const [mongoOk, redisOk] = await Promise.all([pingMongo(), pingRedis()]);
    if (mongoOk && redisOk) {
      return reply.code(200).send({ status: "ok", mongo: true, redis: true });
    }
    return reply.code(503).send({ status: "degraded", mongo: mongoOk, redis: redisOk });
  });

  app.post("/v1/chat/completions", async (req, reply) => {
    const tsIn = new Date();
    const start = performance.now();

    const authHeader = req.headers["authorization"];
    const rawKey = typeof authHeader === "string" ? authHeader.replace(/^Bearer\s+/i, "") : undefined;
    if (!rawKey) {
      return reply.code(401).send({ error: { message: "missing Authorization: Bearer <key>", type: "kavach_auth_error" } });
    }

    const keyConfig = await resolveKeyConfig(rawKey);
    if (!keyConfig) {
      return reply.code(401).send({ error: { message: "invalid API key", type: "kavach_auth_error" } });
    }

    let upstreamApiKey: string;
    try {
      upstreamApiKey = resolveUpstreamKey(keyConfig.upstreamKeyRef);
    } catch (err) {
      if (err instanceof UpstreamCredentialMissingError) {
        req.log.error({ ref: err.ref }, "upstream credential env var is not set");
        return reply
          .code(500)
          .send({ error: { message: "server misconfiguration: upstream credential unavailable", type: "kavach_config_error" } });
      }
      throw err;
    }

    const rawBody = (req as unknown as { rawBody: Buffer }).rawBody;

    // Phase 2 (plan §5): Stage 1 only - Stage 2/3 don't exist yet. `detectionEnabled:
    // false` reproduces the exact Phase 1 passthrough path (D#, plan P5) so the
    // "overhead of nothing" baseline stays independently re-measurable.
    const detectionEnabled = keyConfig.detectionEnabled !== false;
    let cascadeVerdict: "allow" | "flag" | "block" = "allow";
    let cascadeResolvedAtStage: 1 | "none" = "none";
    let cascadeSignals: Record<string, unknown> = {};
    let stage1LatencyMs: number | undefined;

    if (detectionEnabled) {
      const stage1Start = performance.now();
      const userMessages = extractUserMessageTexts(req.body);
      const cascade = runStage1Cascade(userMessages, keyConfig.sensitivity);
      stage1LatencyMs = performance.now() - stage1Start;

      cascadeVerdict = cascade.verdict;
      cascadeResolvedAtStage = cascade.resolvedAtStage;
      cascadeSignals = { truncatedScan: cascade.truncatedScan, ruleHits: cascade.ruleHits };

      if (cascade.verdict === "block") {
        const tsOut = new Date();
        reply.code(400).send({
          error: { message: "Request blocked by Kavach security gateway.", type: "kavach_blocked" },
        });
        logRequestFireAndForget(
          {
            keyId: keyConfig.apiKeyHash,
            tsIn,
            tsOut,
            upstreamLatencyMs: 0,
            totalLatencyMs: performance.now() - start,
            requestBodyText: rawBody?.toString("utf-8") ?? "",
            responseBodyText: "[blocked by Kavach Stage 1]",
            verdict: cascadeVerdict,
            resolvedAtStage: cascadeResolvedAtStage,
            signals: cascadeSignals,
            stage1LatencyMs,
          },
          req.log,
        );
        return;
      }
    }

    let result;
    try {
      result = await forwardChatCompletions(req, reply, {
        baseUrl: keyConfig.upstreamBaseUrl,
        apiKey: upstreamApiKey,
      });
    } catch (err) {
      if (err instanceof UpstreamFailureError) {
        // proxy.ts already wrote the structured error response to the client.
        const tsOut = new Date();
        logRequestFireAndForget(
          {
            keyId: keyConfig.apiKeyHash,
            tsIn,
            tsOut,
            upstreamLatencyMs: performance.now() - start,
            totalLatencyMs: performance.now() - start,
            requestBodyText: rawBody?.toString("utf-8") ?? "",
            responseBodyText: `[upstream failure: ${err.reason}]`,
            verdict: cascadeVerdict,
            resolvedAtStage: cascadeResolvedAtStage,
            signals: cascadeSignals,
            stage1LatencyMs,
          },
          req.log,
        );
        return;
      }
      throw err;
    }

    const tsOut = new Date();
    logRequestFireAndForget(
      {
        keyId: keyConfig.apiKeyHash,
        tsIn,
        tsOut,
        upstreamLatencyMs: result.upstreamLatencyMs,
        totalLatencyMs: performance.now() - start,
        requestBodyText: rawBody?.toString("utf-8") ?? "",
        responseBodyText: result.responseBodyText,
        verdict: cascadeVerdict,
        resolvedAtStage: cascadeResolvedAtStage,
        signals: cascadeSignals,
        stage1LatencyMs,
      },
      req.log,
    );
  });

  return app;
}

/**
 * Fire-and-forget (D1, Phase 1 review): the response/stream has already been released
 * to the client by the time this is called (proxy.ts's reply.raw.end() already ran).
 * A Mongo hiccup on the log write must never add client-perceived latency or crash
 * request handling - it's diagnostic data, not part of the request/response contract.
 */
function logRequestFireAndForget(input: LogRequestInput, log: FastifyInstance["log"]): void {
  logRequest(input).catch((err) => {
    log.error({ err }, "failed to write request log (non-fatal, fire-and-forget)");
  });
}

async function main() {
  const app = buildServer();
  await app.listen({ port: ENV.PORT, host: "0.0.0.0" });
  app.log.info(`Kavach service (Phase 1 passthrough) listening on :${ENV.PORT}`);
}

// Windows note: import.meta.url is always a forward-slash file:// URL, while
// process.argv[1] is a native path (backslashes on Windows) - comparing them as
// plain strings never matches there. pathToFileURL normalizes both sides.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
