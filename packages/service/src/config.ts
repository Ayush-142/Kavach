import { createHash } from "node:crypto";
import { ENV } from "./env.js";
import { keysCollection, type KeyDocument } from "./mongo.js";
import { TtlCache } from "./configCache.js";

export function hashApiKey(rawKey: string): string {
  return createHash("sha256").update(rawKey, "utf-8").digest("hex");
}

export class UpstreamCredentialMissingError extends Error {
  constructor(public readonly ref: string) {
    super(`upstream credential env var '${ref}' is not set`);
  }
}

/**
 * Phase 7: distinct from UpstreamFailureError (proxy.ts) - that type means "the LLM
 * provider failed"; this one means "we couldn't even determine who's calling or what
 * their policy is" (Mongo down, config lookup threw). Keeping them separate matters
 * for log/metric analysis grouped by error type - conflating an internal-dependency
 * failure with an upstream-provider failure would misattribute one as the other.
 */
export class ConfigLookupUnavailableError extends Error {
  constructor(cause: unknown) {
    super("key config lookup failed (Mongo unavailable)", { cause });
  }
}

// KeyDocument | null: null is cached deliberately (negative caching, see configCache.ts).
const configCache = new TtlCache<KeyDocument | null>(ENV.CONFIG_CACHE_TTL_MS);

/**
 * Looks up a key's config by its raw (client-supplied) API key. Never logs the raw key.
 * TTL-cached (D1, Phase 1 review) - see configCache.ts for the negative-caching and
 * staleness rationale, and KAVACH_ARCHITECTURE.md §7 for the documented consequence.
 *
 * Phase 7: a cache miss that hits a down Mongo throws ConfigLookupUnavailableError
 * rather than letting the driver error propagate uncaught - config lookup fails
 * closed by necessity (no way to authorize or apply policy for a key that can't be
 * looked up), and the caller (server.ts) turns this into a clean 503, not a 500 that
 * echoes the driver's raw error message back to the client.
 */
export async function resolveKeyConfig(rawKey: string): Promise<KeyDocument | null> {
  const hash = hashApiKey(rawKey);

  const cached = configCache.get(hash);
  if (cached.hit) return cached.value;

  let doc: KeyDocument | null;
  try {
    doc = await keysCollection().findOne({ apiKeyHash: hash }, { projection: { _id: 0 } });
  } catch (err) {
    throw new ConfigLookupUnavailableError(err);
  }
  configCache.set(hash, doc);
  return doc;
}

/**
 * Phase 6: called by the admin PATCH route immediately after a key's config is updated
 * in Mongo, so the edit takes effect on the very next request instead of waiting out
 * CONFIG_CACHE_TTL_MS. apiKeyHash is already the exact cache key resolveKeyConfig uses
 * internally, and the admin route only ever has the hash (the raw key is never
 * persisted past seed-time) - no re-hashing needed.
 */
export function invalidateKeyConfig(apiKeyHash: string): void {
  configCache.delete(apiKeyHash);
}

/**
 * R1: resolves the actual upstream credential from the environment at request time -
 * never from Mongo. Throws (not a silent fallback) if the referenced env var is unset,
 * per the explicit "no fallback" decision.
 */
export function resolveUpstreamKey(upstreamKeyRef: string): string {
  const value = process.env[upstreamKeyRef];
  if (!value) {
    throw new UpstreamCredentialMissingError(upstreamKeyRef);
  }
  return value;
}
