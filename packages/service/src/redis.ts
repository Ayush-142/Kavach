import { createClient, type RedisClientType } from "redis";
import { ENV } from "./env.js";

const HEALTH_CHECK_TIMEOUT_MS = 2000;

let client: RedisClientType | undefined;

function getRedisClient(): RedisClientType {
  if (!client) {
    client = createClient({
      url: ENV.REDIS_URL,
      socket: {
        connectTimeout: HEALTH_CHECK_TIMEOUT_MS,
        // Don't let the client retry forever in the background when Redis is down -
        // pingRedis() below decides freshness per call via its own timeout race.
        reconnectStrategy: false,
      },
    });
    client.on("error", () => {
      // Swallowed deliberately: pingRedis() is the health signal this service acts
      // on; an unhandled 'error' event would otherwise crash the process.
    });
  }
  return client;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("redis health check timed out")), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Bug (BUGLOG.md 2026-07-29): an earlier version of this function hung indefinitely
 * when Redis died mid-connection, because the underlying client neither failed fast
 * nor gave up retrying. /health must never hang - it always resolves within
 * HEALTH_CHECK_TIMEOUT_MS regardless of what the client library does internally.
 */
export async function pingRedis(): Promise<boolean> {
  try {
    const c = getRedisClient();
    if (!c.isOpen) {
      await withTimeout(c.connect(), HEALTH_CHECK_TIMEOUT_MS);
    }
    const reply = await withTimeout(c.ping(), HEALTH_CHECK_TIMEOUT_MS);
    return reply === "PONG";
  } catch {
    // A stale/broken connection object must not be reused on the next health check.
    client = undefined;
    return false;
  }
}
