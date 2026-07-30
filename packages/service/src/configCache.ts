/**
 * In-process TTL cache for per-key config lookups (KAVACH_ARCHITECTURE.md §7).
 *
 * Real measurement (eval/BUDGETS.md, 2026-07-29): the Mongo `findOne` lookup alone
 * cost p50=2.6ms/p95=2.9ms on every single request, on the critical path before
 * forwarding could even start - roughly half the total proxy overhead. Per-key config
 * is read-heavy, tiny, and changes rarely: a textbook cache candidate.
 *
 * Negative caching is deliberate, not an afterthought: without it, a stream of
 * requests using unknown/garbage keys would bypass the cache entirely and hammer
 * Mongo on every single one - exactly the adversarial traffic shape this product
 * expects to see, and exactly the shape a cache is supposed to absorb.
 *
 * Staleness tradeoff (documented, not hidden - see KAVACH_ARCHITECTURE.md §7): a
 * revoked or modified key remains honored for up to TTL seconds after the change.
 * Operators running fail-closed can lower TTL at a latency cost. Phase 6's management
 * UI should get an explicit invalidation path so key edits don't have to wait out the TTL.
 */

export interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export class TtlCache<T> {
  private readonly store = new Map<string, CacheEntry<T>>();

  constructor(private readonly ttlMs: number) {}

  get(key: string): { hit: true; value: T } | { hit: false } {
    const entry = this.store.get(key);
    if (!entry) return { hit: false };
    if (Date.now() >= entry.expiresAt) {
      this.store.delete(key);
      return { hit: false };
    }
    return { hit: true, value: entry.value };
  }

  set(key: string, value: T): void {
    this.store.set(key, { value, expiresAt: Date.now() + this.ttlMs });
  }

  /** Phase 6: single-entry invalidation for the admin PATCH route - lets a key edit take
   * effect immediately instead of waiting out the TTL (KAVACH_ARCHITECTURE.md §7's
   * explicit ask). Deliberately narrower than clear() below: an admin edit to one key
   * should not evict every other key's still-valid cache entry. */
  delete(key: string): void {
    this.store.delete(key);
  }

  /** Test/ops hook - not used on the request hot path. */
  clear(): void {
    this.store.clear();
  }

  get size(): number {
    return this.store.size;
  }
}
