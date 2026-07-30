import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { ENV } from "./env.js";

/**
 * node:crypto's timingSafeEqual throws on unequal-length buffers, and the resulting
 * error path leaks length information (whether the check reached the constant-time
 * comparison at all correlates with input length). Hashing both sides first produces
 * fixed-length (32-byte) inputs regardless of the original token's length, so
 * timingSafeEqual never throws and there is no length-dependent branch.
 */
function constantTimeTokenEquals(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a, "utf-8").digest();
  const digestB = createHash("sha256").update(b, "utf-8").digest();
  return timingSafeEqual(digestA, digestB);
}

/**
 * Phase 6: auth for /admin/* routes only - a completely separate code path from
 * resolveKeyConfig/hashApiKey/keysCollection (config.ts). A leaked per-key API key must
 * never satisfy this check, and the admin token must never be accepted on
 * /v1/chat/completions - registered only inside the /admin plugin scope in server.ts,
 * never globally.
 */
export async function requireAdminToken(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!ENV.ADMIN_TOKEN) {
    reply.code(503).send({ error: { message: "admin API not configured", type: "kavach_admin_unconfigured" } });
    return;
  }
  const authHeader = req.headers["authorization"];
  const token = typeof authHeader === "string" ? authHeader.replace(/^Bearer\s+/i, "") : undefined;
  if (!token || !constantTimeTokenEquals(token, ENV.ADMIN_TOKEN)) {
    reply.code(401).send({ error: { message: "invalid or missing admin token", type: "kavach_admin_auth_error" } });
  }
}
