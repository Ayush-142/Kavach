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

  // Phase 7: the Stage 2 reference index (eval/data/stage2_index.json) is gitignored
  // and reached via a hardcoded repo-relative path by default (stage2Runtime.ts) - that
  // assumption breaks inside a container. Overridable so a deployment can bind-mount
  // the built index file anywhere and point at it explicitly.
  STAGE2_INDEX_PATH: process.env.STAGE2_INDEX_PATH,

  // Phase 7: the `requests` collection stores full request/response bodies with no
  // retention bound - unbounded disk growth on a shared VM. A TTL index (mongo.ts) is
  // built from this at startup.
  REQUEST_LOG_RETENTION_DAYS: Number(optional("REQUEST_LOG_RETENTION_DAYS", "14")),

  // Phase 6: shared secret for /admin/* routes, deliberately separate from per-key auth
  // (keysCollection/hashApiKey) - a leaked per-key API key must never grant admin access,
  // and vice versa. No fallback: unset means the admin API is disabled (401/503), never
  // "open with an empty token".
  ADMIN_TOKEN: process.env.ADMIN_TOKEN,
  ADMIN_UI_ORIGIN: optional("ADMIN_UI_ORIGIN", "http://localhost:3000"),

  // Phase 6: $/1M-total-tokens rate, keyed by exact upstreamBaseUrl. Parsed fail-open -
  // cost is diagnostic/informational only, never a security- or correctness-relevant
  // control like sensitivity/availabilityMode, so malformed config degrades to "no rates
  // configured" rather than crashing startup.
  UPSTREAM_COST_PER_1M_TOKENS_USD: parseRateTable(optional("UPSTREAM_COST_PER_1M_TOKENS_USD", "{}")),
} as const;

function parseRateTable(raw: string): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object") return parsed as Record<string, number>;
  } catch {
    // malformed config -> "no rates configured", not a startup crash
  }
  return {};
}
