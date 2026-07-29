import Fastify, { type FastifyInstance } from "fastify";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { ENV } from "./env.js";
import { resolveKeyConfig, resolveUpstreamKey, UpstreamCredentialMissingError } from "./config.js";
import { forwardChatCompletions, UpstreamFailureError } from "./proxy.js";
import { logRequest, type LogRequestInput } from "./logging.js";
import { pingMongo } from "./mongo.js";
import { pingRedis } from "./redis.js";
import { extractUserMessageTexts, runCascade, type Stage2Runtime } from "./cascade.js";
import { loadStage2Runtime } from "./stage2Runtime.js";

/**
 * `stage2` is injected (not loaded internally) so `buildServer()` stays synchronous and
 * testable without paying the ~55-60s model cold-load cost - `main()` below is the only
 * caller that does the real eager-load-before-listen() sequence (Phase 3 plan). Passing
 * nothing (the default, `null`) means Stage 2 is unavailable - every request falls back
 * to Stage-1-only per key `availabilityMode` (§3.4), same as a genuine load failure.
 */
export function buildServer(stage2: Stage2Runtime | null = null): FastifyInstance {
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
    const stage2Ok = stage2 !== null;
    if (mongoOk && redisOk) {
      return reply.code(200).send({ status: "ok", mongo: true, redis: true, stage2: stage2Ok });
    }
    return reply.code(503).send({ status: "degraded", mongo: mongoOk, redis: redisOk, stage2: stage2Ok });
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

    // `detectionEnabled: false` reproduces the exact Phase 1 passthrough path (D#, plan
    // P5) so the "overhead of nothing" baseline stays independently re-measurable.
    const detectionEnabled = keyConfig.detectionEnabled !== false;
    let cascadeVerdict: "allow" | "flag" | "block" = "allow";
    let cascadeResolvedAtStage: 1 | 2 | "none" = "none";
    let cascadeSignals: Record<string, unknown> = {};
    let stage1LatencyMs: number | undefined;
    let stage2LatencyMs: number | undefined;

    if (detectionEnabled) {
      const userMessages = extractUserMessageTexts(req.body);
      const cascade = await runCascade(userMessages, keyConfig.sensitivity, stage2);
      stage1LatencyMs = cascade.stage1LatencyMs;
      stage2LatencyMs = cascade.stage2LatencyMs;

      cascadeVerdict = cascade.verdict;
      cascadeResolvedAtStage = cascade.resolvedAtStage;
      cascadeSignals = {
        truncatedScan: cascade.truncatedScan,
        ruleHits: cascade.ruleHits,
        stage2Ran: cascade.stage2Ran,
        stage2TruncatedScan: cascade.stage2TruncatedScan,
        stage2MaxSimilarity: cascade.stage2MaxSimilarity,
        stage2MatchedRefId: cascade.stage2MatchedRefId,
      };

      // §3.4 availability policy, wired for the first time (Phase 3): Stage 2 is the
      // first stage that can genuinely fail to load. `fail_closed` keys must not
      // silently downgrade to Stage-1-only protection when that happens - `fail_open`
      // keys already get that downgrade for free via runCascade's `stage2: null` path.
      if (!cascade.stage2Ran && stage2 === null && keyConfig.availabilityMode === "fail_closed" && cascadeVerdict === "allow") {
        cascadeVerdict = "block";
        cascadeSignals.blockedByAvailabilityPolicy = true;
      }

      if (cascadeVerdict === "block") {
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
            responseBodyText: cascadeSignals.blockedByAvailabilityPolicy
              ? "[blocked by Kavach availability policy: Stage 2 unavailable, fail_closed]"
              : `[blocked by Kavach Stage ${cascadeResolvedAtStage}]`,
            verdict: cascadeVerdict,
            resolvedAtStage: cascadeResolvedAtStage,
            signals: cascadeSignals,
            stage1LatencyMs,
            stage2LatencyMs,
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
            stage2LatencyMs,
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
        stage2LatencyMs,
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
  // Eager load, before listen() - cold load is ~55-60s (measured); a lazy first-request
  // load would make that request pay the cost and look like a budget violation.
  console.log("loading Stage 2 embedding model (~55-60s)...");
  const stage2 = await loadStage2Runtime();
  console.log(stage2 ? "Stage 2 ready." : "Stage 2 unavailable - falling back per key availabilityMode.");

  const app = buildServer(stage2);
  await app.listen({ port: ENV.PORT, host: "0.0.0.0" });
  app.log.info(`Kavach service listening on :${ENV.PORT}`);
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
