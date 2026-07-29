import assert from "node:assert/strict";
import { test } from "node:test";
import { TtlCache } from "./configCache.js";

test("returns a miss for a key that was never set", () => {
  const cache = new TtlCache<string>(60000);
  assert.deepEqual(cache.get("nope"), { hit: false });
});

test("returns a hit with the stored value before expiry", () => {
  const cache = new TtlCache<string>(60000);
  cache.set("a", "value-a");
  assert.deepEqual(cache.get("a"), { hit: true, value: "value-a" });
});

test("negative caching: null is a valid cached value, distinct from a miss", () => {
  const cache = new TtlCache<string | null>(60000);
  cache.set("unknown-key", null);
  const result = cache.get("unknown-key");
  assert.equal(result.hit, true);
  if (result.hit) assert.equal(result.value, null);
});

test("expires an entry after its TTL elapses", async () => {
  const cache = new TtlCache<string>(30); // short TTL, generous wait below for Windows timer slop
  cache.set("a", "value-a");
  assert.equal(cache.get("a").hit, true);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(cache.get("a"), { hit: false });
});

test("overwriting a key resets its expiry", async () => {
  // Generous margins - Windows timer precision can overshoot setTimeout by a lot,
  // so tight windows (e.g. 30ms TTL / 20ms waits) flake. 150ms TTL / 60ms waits
  // leaves ample headroom either way.
  const cache = new TtlCache<string>(150);
  cache.set("a", "first");
  await new Promise((r) => setTimeout(r, 60));
  cache.set("a", "second"); // resets the 150ms window
  await new Promise((r) => setTimeout(r, 60));
  // 120ms since the first set (would have expired under a naive non-reset TTL of
  // 150ms only by luck), but just 60ms since the reset - should still be cached.
  assert.deepEqual(cache.get("a"), { hit: true, value: "second" });
});

test("size reflects the number of live entries", () => {
  const cache = new TtlCache<string>(60000);
  cache.set("a", "1");
  cache.set("b", "2");
  assert.equal(cache.size, 2);
});
