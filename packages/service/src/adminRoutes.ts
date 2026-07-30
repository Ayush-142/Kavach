import type { FastifyInstance } from "fastify";
import {
  listKeys,
  getKeyByHash,
  patchKeyConfig,
  getKeyStats,
  listReviewQueue,
  listRecentTraffic,
  type StatsWindow,
  type KeyPatch,
} from "./adminQueries.js";

const VALID_SENSITIVITY = ["strict", "balanced", "permissive"] as const;
const VALID_AVAILABILITY = ["fail_open", "fail_closed"] as const;
const VALID_WINDOWS = ["1h", "24h", "7d", "30d", "all"] as const;
const VALID_VERDICTS = ["flag", "block"] as const;
const MAX_LABEL_LENGTH = 64;

function isValidWindow(w: unknown): w is StatsWindow {
  return typeof w === "string" && (VALID_WINDOWS as readonly string[]).includes(w);
}

/**
 * Phase 6 admin API. Registered by server.ts inside an encapsulated /admin plugin scope
 * (CORS + requireAdminToken preHandler already applied there) - this module only wires
 * routes to adminQueries.ts, no auth logic of its own.
 */
export function registerAdminRoutes(app: FastifyInstance): void {
  app.get("/keys", async (_req, reply) => {
    const keys = await listKeys();
    return reply.send({ keys });
  });

  app.get<{ Params: { keyId: string }; Querystring: { window?: string } }>(
    "/keys/:keyId/stats",
    async (req, reply) => {
      const { keyId } = req.params;
      const key = await getKeyByHash(keyId);
      if (!key) return reply.code(404).send({ error: { message: "unknown key", type: "kavach_not_found" } });

      const windowParam = req.query.window ?? "24h";
      if (!isValidWindow(windowParam)) {
        return reply
          .code(400)
          .send({ error: { message: `window must be one of ${VALID_WINDOWS.join(", ")}`, type: "kavach_bad_request" } });
      }

      const stats = await getKeyStats(keyId, windowParam);
      return reply.send(stats);
    },
  );

  app.patch<{ Params: { keyId: string }; Body: unknown }>("/keys/:keyId", async (req, reply) => {
    const { keyId } = req.params;
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return reply.code(400).send({ error: { message: "request body must be an object", type: "kavach_bad_request" } });
    }

    const input = body as Record<string, unknown>;
    const allowedFields = ["sensitivity", "availabilityMode", "outputScanning", "label"];
    const unknownFields = Object.keys(input).filter((k) => !allowedFields.includes(k));
    if (unknownFields.length > 0) {
      return reply
        .code(400)
        .send({ error: { message: `unknown field(s): ${unknownFields.join(", ")}`, type: "kavach_bad_request" } });
    }
    if (Object.keys(input).length === 0) {
      return reply.code(400).send({ error: { message: "request body must not be empty", type: "kavach_bad_request" } });
    }

    const patch: KeyPatch = {};

    if ("sensitivity" in input) {
      if (!(VALID_SENSITIVITY as readonly unknown[]).includes(input.sensitivity)) {
        return reply
          .code(400)
          .send({ error: { message: `sensitivity must be one of ${VALID_SENSITIVITY.join(", ")}`, type: "kavach_bad_request" } });
      }
      patch.sensitivity = input.sensitivity as KeyPatch["sensitivity"];
    }

    if ("availabilityMode" in input) {
      if (!(VALID_AVAILABILITY as readonly unknown[]).includes(input.availabilityMode)) {
        return reply.code(400).send({
          error: { message: `availabilityMode must be one of ${VALID_AVAILABILITY.join(", ")}`, type: "kavach_bad_request" },
        });
      }
      patch.availabilityMode = input.availabilityMode as KeyPatch["availabilityMode"];
    }

    if ("outputScanning" in input) {
      if (typeof input.outputScanning !== "boolean") {
        return reply.code(400).send({ error: { message: "outputScanning must be a boolean", type: "kavach_bad_request" } });
      }
      patch.outputScanning = input.outputScanning;
    }

    if ("label" in input) {
      const label = typeof input.label === "string" ? input.label.trim() : undefined;
      if (!label || label.length === 0 || label.length > MAX_LABEL_LENGTH) {
        return reply.code(400).send({
          error: { message: `label must be a non-empty string of at most ${MAX_LABEL_LENGTH} characters`, type: "kavach_bad_request" },
        });
      }
      patch.label = label;
    }

    const updated = await patchKeyConfig(keyId, patch);
    if (!updated) return reply.code(404).send({ error: { message: "unknown key", type: "kavach_not_found" } });
    return reply.send({ key: updated });
  });

  app.get<{ Querystring: { keyId?: string; verdict?: string; limit?: string; cursor?: string } }>(
    "/review",
    async (req, reply) => {
      const { keyId, cursor } = req.query;
      const verdictParam = req.query.verdict ?? "flag";
      if (!(VALID_VERDICTS as readonly string[]).includes(verdictParam)) {
        return reply
          .code(400)
          .send({ error: { message: `verdict must be one of ${VALID_VERDICTS.join(", ")}`, type: "kavach_bad_request" } });
      }
      const limit = Math.min(Math.max(Number(req.query.limit ?? "50") || 50, 1), 200);

      const page = await listReviewQueue({
        keyId,
        verdict: verdictParam as "flag" | "block",
        limit,
        cursor,
      });
      return reply.send(page);
    },
  );

  app.get<{ Querystring: { limit?: string } }>("/traffic/recent", async (req, reply) => {
    const limit = Math.min(Math.max(Number(req.query.limit ?? "50") || 50, 1), 200);
    const items = await listRecentTraffic(limit);
    return reply.send({ items });
  });

  app.get("/overview", async (_req, reply) => {
    const keys = await listKeys();
    const stats = await Promise.all(keys.map((k) => getKeyStats(k.apiKeyHash, "24h")));
    return reply.send({ keys, stats });
  });
}
