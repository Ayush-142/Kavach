import { config as loadDotenv } from "dotenv";
import path from "node:path";

// Compiled location is dist/src/env.js, so the package root (where .env lives) is two
// levels up, not one - see BUGLOG.md's rootDir-path-drift entries for why this class
// of bug keeps recurring after the rootDir/outDir layout changed mid-session.
loadDotenv({ path: path.resolve(import.meta.dirname, "..", "..", ".env") });

function optional(name: string, fallback: string): string {
  return process.env[name] ?? fallback;
}

export const ENV = {
  PORT: Number(optional("PORT", "8787")),
  MONGO_URI: optional("MONGO_URI", "mongodb://localhost:27017"),
  MONGO_DB: optional("MONGO_DB", "kavach"),
  REDIS_URL: optional("REDIS_URL", "redis://localhost:6379"),

  // R3: deliberate, configurable body limit sized for LLM traffic (Fastify's 1MB
  // default would 413 real long-context requests).
  BODY_LIMIT_BYTES: Number(optional("BODY_LIMIT_BYTES", String(25 * 1024 * 1024))),

  // R2: upstream timeout policy, all routed through the same structured-error path.
  UPSTREAM_HEADERS_TIMEOUT_MS: Number(optional("UPSTREAM_HEADERS_TIMEOUT_MS", "30000")),
  UPSTREAM_STREAM_IDLE_TIMEOUT_MS: Number(optional("UPSTREAM_STREAM_IDLE_TIMEOUT_MS", "30000")),
  UPSTREAM_NONSTREAM_TOTAL_TIMEOUT_MS: Number(optional("UPSTREAM_NONSTREAM_TOTAL_TIMEOUT_MS", "120000")),

  // D1 (Phase 1 review): per-key config cache TTL. Documented staleness tradeoff in
  // KAVACH_ARCHITECTURE.md §7 - a revoked/modified key is honored for up to this long.
  CONFIG_CACHE_TTL_MS: Number(optional("CONFIG_CACHE_TTL_MS", "60000")),
} as const;
