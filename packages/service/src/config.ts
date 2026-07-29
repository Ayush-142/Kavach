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

// KeyDocument | null: null is cached deliberately (negative caching, see configCache.ts).
const configCache = new TtlCache<KeyDocument | null>(ENV.CONFIG_CACHE_TTL_MS);

/**
 * Looks up a key's config by its raw (client-supplied) API key. Never logs the raw key.
 * TTL-cached (D1, Phase 1 review) - see configCache.ts for the negative-caching and
 * staleness rationale, and KAVACH_ARCHITECTURE.md §7 for the documented consequence.
 */
export async function resolveKeyConfig(rawKey: string): Promise<KeyDocument | null> {
  const hash = hashApiKey(rawKey);

  const cached = configCache.get(hash);
  if (cached.hit) return cached.value;

  const doc = await keysCollection().findOne({ apiKeyHash: hash }, { projection: { _id: 0 } });
  configCache.set(hash, doc);
  return doc;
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
