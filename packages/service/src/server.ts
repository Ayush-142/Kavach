import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { OUTPUT_LEAK_SIMILARITY_CUTOFF } from "@kavach/core";
import { ENV } from "./env.js";
import { resolveKeyConfig, resolveUpstreamKey, UpstreamCredentialMissingError, ConfigLookupUnavailableError } from "./config.js";
import { forwardChatCompletions, UpstreamFailureError } from "./proxy.js";
import { logRequest, type LogRequestInput } from "./logging.js";
import { pingMongo, ensureRequestLogTtlIndex, ensureRequestIndexes, ensureKeysIndexes } from "./mongo.js";
import { pingRedis } from "./redis.js";
import { extractUserMessageTexts, runCascade, type Stage2Runtime } from "./cascade.js";
import { loadStage2Runtime } from "./stage2Runtime.js";
import { loadOutputScanRuntime, type OutputScanRuntime } from "./outputScanRuntime.js";
import { generateCanaryToken, injectCanary, type OutputScanConfig } from "./outputScan.js";
import { requireAdminToken } from "./adminAuth.js";
import { registerAdminRoutes } from "./adminRoutes.js";
import { registerDemoScanRoute } from "./demoScan.js";

/** Mutable holder so a background load (Phase 7) can swap the runtime in after
 * `app.listen()` without the route handler or /health closing over a stale snapshot. */
export interface Stage2Box {
  current: Stage2Runtime | null;
}
export interface OutputScanBox {
  current: OutputScanRuntime | null;
}

export type KavachServer = FastifyInstance & { stage2Box: Stage2Box; outputScanBox: OutputScanBox };

/**
 * `stage2`/`outputScanRuntime` are injected (not loaded internally) so `buildServer()`
 * stays synchronous and testable without paying the ~55-60s model cold-load cost.
 * Passing nothing (the default, `null`) means that stage is unavailable at build time -
 * every request falls back per key `availabilityMode` (§3.4), same as a genuine load
 * failure.
 *
 * Phase 7: these initial values are wrapped in `stage2Box`/`outputScanBox`, mutable
 * holders exposed on the returned app. `main()` below calls `app.listen()` immediately
 * (no longer blocking on the ~55-60s cold load first) and updates `.current` on each
 * box once the background load resolves - the route handler and `/health` always read
 * `.current`, so a request arriving mid-warmup sees exactly the same "stage2
 * unavailable" behavior as a genuine load failure (§3.4's existing contract, not a new
 * one). Tests that call `buildServer()` synchronously are unaffected.
 */
export function buildServer(stage2: Stage2Runtime | null = null, outputScanRuntime: OutputScanRuntime | null = null): KavachServer {
  const app = Fastify({
    // Phase 7 finding (eval/PHASE7_RESULTS.md): without this, Fastify's default
    // logger is a no-op (abstract-logging's nullLogger) - every app.log.info/.error
    // call in this file, including the "Stage 2 ready."/"Output scan ready." warmup
    // lines the Phase 7 plan explicitly required to be visible, was silently
    // swallowed in the deployed container. `true` -> pino at its default "info"
    // level, JSON to stdout - exactly what `docker logs` captures.
    logger: true,
    bodyLimit: ENV.BODY_LIMIT_BYTES, // R3: deliberate limit for real LLM payloads
    // Phase: /demo/scan's per-IP rate limiting needs the real client IP, not Caddy's
    // (the deployed VM puts Caddy in front of this service - see PHASE7_RUNBOOK.md §5).
    // Caddy's reverse_proxy sets X-Forwarded-For by default; trustProxy makes
    // req.ip read it instead of the immediate socket peer. No other route reads
    // req.ip today (/v1 auth is per-key, not IP-based), so this has no effect on
    // existing behavior.
    trustProxy: true,
  }) as unknown as KavachServer;
  app.stage2Box = { current: stage2 };
  app.outputScanBox = { current: outputScanRuntime };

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

  // Phase 7 backstop: any error that reaches here uncaught (not one of the specific
  // typed responses already sent inline below) gets a safe generic body instead of
  // Fastify's default handler, which echoes err.message - that can leak internal
  // detail (e.g. a raw Mongo driver error) to the client. Same kavach_unavailable
  // type as the config-lookup 503 below, since both mean "an internal dependency
  // failed", not "your request was bad" or "the LLM provider failed".
  app.setErrorHandler((err, _req, reply) => {
    app.log.error({ err }, "uncaught error, returning generic kavach_unavailable response");
    reply.code(503).send({ error: { message: "service temporarily unavailable", type: "kavach_unavailable" } });
  });

  app.get("/health", async (_req, reply) => {
    const [mongoOk, redisOk] = await Promise.all([pingMongo(), pingRedis()]);
    const stage2Ok = app.stage2Box.current !== null;
    const outputScanOk = app.outputScanBox.current !== null;
    if (mongoOk && redisOk) {
      return reply.code(200).send({ status: "ok", mongo: true, redis: true, stage2: stage2Ok, outputScan: outputScanOk });
    }
    return reply.code(503).send({ status: "degraded", mongo: mongoOk, redis: redisOk, stage2: stage2Ok, outputScan: outputScanOk });
  });

  // Phase 6: admin API, scoped entirely to this encapsulated plugin registration -
  // Fastify's plugin encapsulation makes it structurally impossible (not just
  // convention) for requireAdminToken or CORS here to leak onto /v1/chat/completions or
  // /health, and for the proxy route's per-key auth to leak into /admin.
  app.register(
    async (adminApp) => {
      await adminApp.register(cors, {
        origin: ENV.ADMIN_UI_ORIGIN,
        methods: ["GET", "PATCH", "OPTIONS"],
        // Explicit allowlist rather than relying on @fastify/cors reflecting the
        // browser's Access-Control-Request-Headers back verbatim.
        allowedHeaders: ["Authorization", "Content-Type"],
      });
      adminApp.addHook("preHandler", requireAdminToken);
      registerAdminRoutes(adminApp);
    },
    { prefix: "/admin" },
  );

  // Public, unauthenticated landing-page playground - detection-only, isolated in its
  // own encapsulated plugin scope (same isolation pattern as /admin above) so its CORS
  // registration can never apply to /v1 or /health. See demoScan.ts's top-of-file
  // comment for the hard "never reaches upstream forwarding" constraint and how it's
  // proven by test.
  app.register(
    async (demoApp) => {
      // Public read-only detection endpoint, no cookies/credentials involved - reflect
      // any origin rather than tying it to ADMIN_UI_ORIGIN, which is a distinct,
      // credentialed surface.
      await demoApp.register(cors, { origin: true, methods: ["POST", "OPTIONS"] });

      // Locally-scoped error handler, deliberately NOT touching the root
      // app.setErrorHandler above (which always forces 503, including for a
      // too-large-body error - correct for /v1 today, but the task's own spec requires
      // a real 413 here). Fastify's plugin encapsulation makes this handler apply only
      // to routes registered on demoApp (i.e. /demo/*) - it structurally cannot affect
      // /v1, /health, or /admin, the same guarantee the /admin block above already
      // relies on for its own CORS/auth scoping.
      demoApp.setErrorHandler((err, req, reply) => {
        const fastifyErr = err as { code?: string };
        if (fastifyErr.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
          reply
            .code(413)
            .send({ error: { message: "Playground text is too long - max 2KB per request.", type: "kavach_demo_payload_too_large" } });
          return;
        }
        req.log.warn({ err }, "invalid /demo/scan request");
        reply.code(400).send({ error: { message: "invalid request body", type: "kavach_demo_invalid_request" } });
      });

      registerDemoScanRoute(demoApp, () => app.stage2Box.current);
    },
    { prefix: "/demo" },
  );

  app.post("/v1/chat/completions", async (req, reply) => {
    const tsIn = new Date();
    const start = performance.now();

    const authHeader = req.headers["authorization"];
    const rawKey = typeof authHeader === "string" ? authHeader.replace(/^Bearer\s+/i, "") : undefined;
    if (!rawKey) {
      return reply.code(401).send({ error: { message: "missing Authorization: Bearer <key>", type: "kavach_auth_error" } });
    }

    let keyConfig;
    try {
      keyConfig = await resolveKeyConfig(rawKey);
    } catch (err) {
      if (err instanceof ConfigLookupUnavailableError) {
        req.log.error({ err }, "config lookup failed (Mongo unavailable)");
        return reply.code(503).send({ error: { message: "service temporarily unavailable", type: "kavach_unavailable" } });
      }
      throw err;
    }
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
      const stage2 = app.stage2Box.current;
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
            upstreamBaseUrl: keyConfig.upstreamBaseUrl,
          },
          req.log,
        );
        return;
      }
    }

    // Phase 5: opt-in per key (seed-key.ts defaults outputScanning:false - a targeted
    // control, not a blanket one, per the Phase 5 plan's D2 deployment-default call).
    // Canary injection modifies the outbound bytes, a deliberate, scoped exception to
    // byte-faithful forwarding for keys that turn this on.
    let requestBodyOverride: Buffer | undefined;
    let outputScanConfig: OutputScanConfig | undefined;
    if (keyConfig.outputScanning) {
      const canaryToken = generateCanaryToken();
      const { modifiedBody, systemPromptText } = injectCanary(req.body, canaryToken);
      requestBodyOverride = Buffer.from(JSON.stringify(modifiedBody), "utf-8");
      outputScanConfig = {
        systemPromptText,
        canaryToken,
        runtime: app.outputScanBox.current,
        availabilityMode: keyConfig.availabilityMode,
        cutoff: OUTPUT_LEAK_SIMILARITY_CUTOFF,
      };
    }

    let result;
    try {
      result = await forwardChatCompletions(
        req,
        reply,
        { baseUrl: keyConfig.upstreamBaseUrl, apiKey: upstreamApiKey },
        { requestBodyOverride, outputScan: outputScanConfig },
      );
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
            upstreamBaseUrl: keyConfig.upstreamBaseUrl,
          },
          req.log,
        );
        return;
      }
      throw err;
    }

    const tsOut = new Date();
    const outputBlocked = result.outputScan?.blocked === true;
    logRequestFireAndForget(
      {
        keyId: keyConfig.apiKeyHash,
        tsIn,
        tsOut,
        upstreamLatencyMs: result.upstreamLatencyMs,
        totalLatencyMs: performance.now() - start,
        requestBodyText: rawBody?.toString("utf-8") ?? "",
        responseBodyText: outputBlocked ? "[blocked by Kavach output scanning]" : result.responseBodyText,
        verdict: outputBlocked ? "block" : cascadeVerdict,
        resolvedAtStage: outputBlocked ? "output" : cascadeResolvedAtStage,
        signals: result.outputScan
          ? {
              ...cascadeSignals,
              canaryMatch: result.outputScan.canaryMatch,
              canaryMatchedVia: result.outputScan.canaryMatchedVia,
              leakSimilarity: result.outputScan.leakSimilarity,
              disclosureFramingHit: result.outputScan.disclosureFramingHit,
              blockedByOutputAvailabilityPolicy: result.outputScan.blockedByAvailabilityPolicy,
            }
          : cascadeSignals,
        stage1LatencyMs,
        stage2LatencyMs,
        outputLatencyMs: result.outputLatencyMs,
        usage: result.usage,
        upstreamBaseUrl: keyConfig.upstreamBaseUrl,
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

/**
 * Phase 7 restart-window decision (KAVACH_ARCHITECTURE.md §9, Phase 3 W2 review): the
 * Stage 2 embedder's ~55-60s cold load used to block `app.listen()`, so every restart
 * had a multi-minute window where the port didn't accept connections at all. That's
 * fixed here by listening first and loading in the background - `buildServer()`'s
 * `stage2Box`/`outputScanBox` let the route handler and `/health` pick up the loaded
 * runtime the moment it's ready, with no new policy branch (a request during warmup
 * looks identical to a genuine load failure - §3.4 already covers it).
 *
 * This does NOT eliminate the connection-refused window outright - process boot and
 * Fastify init before `app.listen()` binds still take a real, if much shorter, amount
 * of time. Only the ~55-60s model-load portion is removed. It also means every
 * restart still has a real, if smaller, cost: `fail_closed` keys have every
 * Stage-2-eligible request blocked for the full warmup duration, since §3.4's
 * fail-closed contract treats "not loaded yet" identically to "failed to load".
 * Accepted trade-off for a single-instance deployment - see the Phase 7 plan for why
 * blue-green (which would remove this too) wasn't chosen.
 */
async function main() {
  const app = buildServer();
  await app.listen({ port: ENV.PORT, host: "0.0.0.0" });
  app.log.info(`Kavach service listening on :${ENV.PORT}`);

  // Not on the startup-blocking path - index creation shouldn't gate accepting
  // connections any more than the Stage 2 warmup below should.
  ensureRequestLogTtlIndex().catch((err) => {
    app.log.error({ err }, "failed to ensure request-log TTL index (non-fatal)");
  });
  ensureRequestIndexes().catch((err) => {
    app.log.error({ err }, "failed to ensure request indexes (non-fatal)");
  });
  ensureKeysIndexes().catch((err) => {
    app.log.error({ err }, "failed to ensure keys indexes (non-fatal)");
  });

  const warmupStart = performance.now();
  console.log("loading Stage 2 embedding model in the background (~55-60s)...");
  loadStage2Runtime()
    .then(async (stage2) => {
      app.stage2Box.current = stage2;
      app.log.info(
        { ms: Math.round(performance.now() - warmupStart), ready: stage2 !== null },
        stage2 ? "Stage 2 ready." : "Stage 2 unavailable - falling back per key availabilityMode.",
      );

      // Shares Stage 2's already-loaded embedder singleton (loadEmbedder() is
      // memoized) - near-instant here, not a second cold-load.
      const outputScanRuntime = await loadOutputScanRuntime();
      app.outputScanBox.current = outputScanRuntime;
      app.log.info(
        outputScanRuntime ? "Output scan ready." : "Output scan unavailable - falling back per key availabilityMode.",
      );
    })
    .catch((err) => {
      app.log.error({ err }, "background Stage 2 / output scan warmup failed unexpectedly");
    });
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
