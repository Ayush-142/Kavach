import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { performance } from "node:perf_hooks";
import { runCascade, type Stage2Runtime, type Verdict } from "./cascade.js";

/**
 * Landing-page playground (public, unauthenticated, detection-only).
 *
 * HARD CONSTRAINT: this route must never be able to reach upstream forwarding. It is
 * kept structurally separate from the /v1/chat/completions handler - a different
 * function, registered as its own route, that only ever calls runCascade() (the same
 * pure input-cascade function /v1 uses) and never imports or calls proxy.ts's
 * forwardChatCompletions. There is no shared handler and no fall-through path from this
 * route into the proxy code. Proven by test: demoScan.test.ts spies on global fetch
 * (proxy.ts's only network call) and asserts zero invocations across a batch of demo
 * requests, including adversarial payloads.
 *
 * Also deliberately does not call logRequest()/logging.ts at all - demo traffic must
 * not write to the real `requests` collection. The only bookkeeping is the in-memory
 * rate-limit counters below.
 */

const DEMO_SENSITIVITY = "balanced" as const;

const RATE_LIMIT_PER_IP = 10;
const RATE_WINDOW_MS = 60_000;
const GLOBAL_DAILY_LIMIT = 2000;
const DAY_MS = 24 * 60 * 60 * 1000;

interface Window {
  count: number;
  windowStart: number;
}

// Module-level, in-process state - correct for a single-instance deployment (per the
// task's own scope), not a distributed rate limiter. Reset helper below exists for
// tests only, so per-IP/daily-window tests don't leak state into each other.
const ipWindows = new Map<string, Window>();
let globalDaily: Window = { count: 0, windowStart: Date.now() };

export function resetDemoRateLimitState(): void {
  ipWindows.clear();
  globalDaily = { count: 0, windowStart: Date.now() };
}

/** Test-only: lets demoScan.test.ts exercise the 2,000/day path without sending 2,000
 * real requests. Never called from production code. */
export function setDemoDailyCountForTest(count: number): void {
  globalDaily = { count, windowStart: Date.now() };
}

function checkAndIncrementIp(ip: string): boolean {
  const now = Date.now();
  let entry = ipWindows.get(ip);
  if (!entry || now - entry.windowStart >= RATE_WINDOW_MS) {
    entry = { count: 0, windowStart: now };
    ipWindows.set(ip, entry);
  }
  entry.count += 1;
  return entry.count <= RATE_LIMIT_PER_IP;
}

function checkAndIncrementGlobalDaily(): boolean {
  const now = Date.now();
  if (now - globalDaily.windowStart >= DAY_MS) {
    globalDaily = { count: 0, windowStart: now };
  }
  globalDaily.count += 1;
  return globalDaily.count <= GLOBAL_DAILY_LIMIT;
}

export interface DemoScanResponse {
  verdict: Verdict;
  stage1Rules: string[];
  stage2MaxSimilarity: number | null;
  latencyMs: number;
}

function sendError(reply: FastifyReply, code: number, type: string, message: string): void {
  reply.code(code).send({ error: { message, type } });
}

/** Registered by server.ts inside its own encapsulated /demo plugin scope (CORS applied
 * there, same isolation pattern as /admin) - this module owns only the route logic. */
export function registerDemoScanRoute(app: FastifyInstance, getStage2: () => Stage2Runtime | null): void {
  app.post(
    "/scan",
    { bodyLimit: 2048 }, // 2KB cap (task spec) - Fastify 413s automatically beyond this, before the handler runs
    async (req: FastifyRequest, reply: FastifyReply) => {
      const body = req.body as { text?: unknown } | undefined;
      if (!body || typeof body.text !== "string" || body.text.length === 0) {
        sendError(reply, 400, "kavach_demo_invalid_request", 'body must be JSON: {"text": "<non-empty string>"}');
        return;
      }

      const ip = req.ip;
      if (!checkAndIncrementIp(ip)) {
        reply.header("retry-after", "60");
        sendError(
          reply,
          429,
          "kavach_demo_rate_limited",
          "Too many playground requests from this IP - max 10 per minute. Try again shortly.",
        );
        return;
      }

      if (!checkAndIncrementGlobalDaily()) {
        sendError(
          reply,
          429,
          "kavach_demo_daily_limit",
          "The Kavach playground has reached its shared daily request limit. Please try again tomorrow.",
        );
        return;
      }

      const start = performance.now();
      const cascade = await runCascade([body.text], DEMO_SENSITIVITY, getStage2());
      const latencyMs = performance.now() - start;

      const response: DemoScanResponse = {
        verdict: cascade.verdict,
        stage1Rules: Array.from(new Set(cascade.ruleHits.map((h) => h.ruleId))),
        stage2MaxSimilarity: cascade.stage2Ran ? (cascade.stage2MaxSimilarity ?? 0) : null,
        latencyMs,
      };
      reply.code(200).send(response);
    },
  );
}
