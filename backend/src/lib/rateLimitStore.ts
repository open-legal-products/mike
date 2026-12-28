import { createHash } from "node:crypto";
import {
  MemoryStore,
  type ClientRateLimitInfo,
  type Options,
  type Store,
} from "express-rate-limit";
import { AppError } from "./appError";
import { redisEnabled } from "./dbq/driver";
import { log, tpl } from "./log";
import { createPollFailureGate } from "./observability/pollFailureGate";
import { reportError } from "./observability/sentry";
import { getRedisProducerConnection, withRedisTimeout } from "./queue/connection";

// Where the rate limiters keep their counts.
//
// Without Redis each API process counts for itself, as it always has. With
// the Redis driver (lib/dbq/driver.ts) the counts live in Redis, so replicas
// share one budget and a restart or a rollout does not hand everybody,
// including somebody guessing passwords, a fresh one.
//
// Redis is never allowed to decide whether the API answers. When it fails,
// this process counts in its own memory until Redis is back: requests go on,
// and they are still limited, per process.

const KEY_PREFIX = "mike:ratelimit:";

/** How long one request may wait for its count before it is counted locally. */
export const RATE_LIMIT_REDIS_TIMEOUT_MS = 500;
/** After a failure, how long requests skip Redis instead of each waiting. */
export const RATE_LIMIT_REDIS_RETRY_MS = 5_000;

// One step, so that a count can never be left without an expiry: a process
// that died between INCR and PEXPIRE would lock its client out for good.
// The window starts at the first hit, as in express-rate-limit's MemoryStore.
const INCREMENT = `
local hits = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {hits, ttl}
`;

// Only takes back a hit that is still counted. DECR on an expired key would
// create one at -1 that never expires.
const DECREMENT = `
local hits = tonumber(redis.call('GET', KEYS[1]) or '0')
if hits > 0 then
  return redis.call('DECR', KEYS[1])
end
return 0
`;

// Shared by every limiter: they use one Redis, so its outage is one outage.
const outage = createPollFailureGate({
  label: "[rate-limit] redis",
  baseDelayMs: RATE_LIMIT_REDIS_RETRY_MS,
  maxDelayMs: RATE_LIMIT_REDIS_RETRY_MS,
});

function redisFailed(error: unknown): void {
  if (!outage.failure(error).report) return;
  log.warn(tpl`[rate-limit] counting in this process until Redis answers again`, error);
  // An unreachable Redis is reported by the queue listeners
  // (queue/consumerErrors.ts). A Redis that answers with a refusal (no
  // scripting, read-only, out of memory) is a setup nobody else would name.
  if (error instanceof Error && error.name === "ReplyError") {
    reportError(
      new AppError("rate_limit.redis_refused", "Redis refused a rate limit command", {
        cause: error,
      }),
      { level: "warning", tags: { component: "rate-limit" } },
    );
  }
}

class RedisRateLimitStore implements Store {
  readonly localKeys = false;
  readonly prefix: string;
  private readonly fallback = new MemoryStore();
  private windowMs = 0;

  constructor(name: string) {
    this.prefix = `${KEY_PREFIX}${name}:`;
  }

  init(options: Options): void {
    this.windowMs = options.windowMs;
    this.fallback.init(options);
    // Commands are refused, not queued, while a connection is being made
    // (queue/connection.ts), so start before the first request needs it.
    getRedisProducerConnection();
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    const reply = await this.run(INCREMENT, key, this.windowMs);
    if (!reply) return this.fallback.increment(key);
    const [totalHits, ttlMs] = reply.value as [number, number];
    return { totalHits, resetTime: new Date(Date.now() + ttlMs) };
  }

  async decrement(key: string): Promise<void> {
    if (!(await this.run(DECREMENT, key))) await this.fallback.decrement(key);
  }

  async resetKey(key: string): Promise<void> {
    await this.fallback.resetKey(key);
    await this.run("return redis.call('DEL', KEYS[1])", key);
  }

  shutdown(): void {
    // The connection belongs to queue/connection.ts.
    this.fallback.shutdown();
  }

  /** The script's reply, or null when Redis did not give one. Never throws. */
  private async run(
    script: string,
    key: string,
    ...args: number[]
  ): Promise<{ value: unknown } | null> {
    if (!outage.ready()) return null;
    try {
      const value = await withRedisTimeout(
        "rate limit",
        () => getRedisProducerConnection().eval(script, 1, this.redisKey(key), ...args),
        RATE_LIMIT_REDIS_TIMEOUT_MS,
      );
      outage.success();
      return { value };
    } catch (error) {
      redisFailed(error);
      return null;
    }
  }

  // Hashed: keys are client addresses and user ids, which have no business
  // being readable in Redis, and a digest bounds their length.
  private redisKey(key: string): string {
    return this.prefix + createHash("sha256").update(key).digest("base64url");
  }
}

/**
 * The store for one limiter. `name` keeps its counts apart from every other
 * limiter's in the shared Redis, so it must be unique and stay the same
 * between releases (rateLimitStore.test.ts checks the names in use).
 */
export function rateLimitStore(name: string): Store {
  return redisEnabled() ? new RedisRateLimitStore(name) : new MemoryStore();
}
