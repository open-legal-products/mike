import { createHash, randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import rateLimit, {
  MemoryStore,
  type ClientRateLimitInfo,
  type Options,
  type Store,
} from "express-rate-limit";
import { AppError } from "./appError";
import { redisEnabled } from "./dbq/driver";
import { log, tpl } from "./log";
import { createPollFailureGate, pollFailureClass } from "./observability/pollFailureGate";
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
// this process goes on from the last total it knew, adding its own hits.
//
// Each process writes its own number of hits, not "one more": the count is
// the sum of them. So a write that is sent twice (ioredis repeats commands
// whose reply a dropped connection lost), or late, or that first has to wait
// for Redis to return, changes nothing it should not, and the next one brings
// Redis up to date with everything counted here meanwhile.

const KEY_PREFIX = "mike:ratelimit:";

/** How long one request may wait for its count before it is counted locally. */
export const RATE_LIMIT_REDIS_TIMEOUT_MS = 500;
/** After a failure, how long requests skip Redis instead of each waiting. */
export const RATE_LIMIT_REDIS_RETRY_MS = 5_000;

/** This process's field in the counts: a restarted one adds to what it left. */
const PROCESS_ID = randomUUID();

// Sets this process's hits and answers with everybody else's. In one step, so
// that no two requests see the same total and no count is left to live forever.
const WRITE = `
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
redis.call('PEXPIRE', KEYS[1], ARGV[3])
local others = -tonumber(ARGV[2])
for _, hits in ipairs(redis.call('HVALS', KEYS[1])) do others = others + tonumber(hits) end
return others
`;

// Shared by every limiter: they use one Redis, so its outage is one outage.
const outage = createPollFailureGate({
  label: "[rate-limit] redis",
  baseDelayMs: RATE_LIMIT_REDIS_RETRY_MS,
  maxDelayMs: RATE_LIMIT_REDIS_RETRY_MS,
});

/** Whether the one command that tries Redis again after a failure is out. */
let probing = false;

function redisFailed(error: unknown): void {
  if (!outage.failure(error).report) return;
  log.warn(tpl`[rate-limit] counting in this process until Redis answers again`, pollFailureClass(error));
  // An unreachable Redis is reported by the queue listeners
  // (queue/consumerErrors.ts). One that is connected and refuses (no
  // scripting, read-only, out of memory) or is too slow, nobody else would name.
  if (getRedisProducerConnection().status === "ready") {
    reportError(
      new AppError("rate_limit.redis_unusable", "Redis is connected but gave no rate limit count", {
        cause: error,
      }),
      { level: "warning", tags: { component: "rate-limit" } },
    );
  }
}

type Count = {
  /** Hits this process took and has not given back. */
  own: number;
  /** The other processes' hits, when Redis last answered. */
  others: number;
};

const stores = new Set<SharedStore>();

/**
 * Windows are the same for everybody and for every process: they are cut from
 * the clock, not from a client's first hit. So a hit belongs to one window
 * whichever process counts it, and express-rate-limit, which does not take a
 * hit back once its window is over, can tell that exactly.
 */
class SharedStore implements Store {
  readonly localKeys = false;
  readonly prefix: string;
  private windowMs = 0;
  private window = 0;
  /** The current window's counts, by client. */
  private counts = new Map<string, Count>();
  /** Clients whose hits here Redis has not been told, or not confirmed. */
  private unsent = new Set<string>();
  private resend: ReturnType<typeof setTimeout> | null = null;

  constructor(name: string) {
    this.prefix = `${KEY_PREFIX}${name}:`;
    stores.add(this);
  }

  init(options: Options): void {
    this.windowMs = options.windowMs;
    // Commands are refused, not queued, while a connection is being made
    // (queue/connection.ts), so start before the first request needs it.
    getRedisProducerConnection();
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    this.enterWindow();
    const resetTime = new Date((this.window + 1) * this.windowMs);
    let count = this.counts.get(key);
    if (!count) this.counts.set(key, (count = { own: 0, others: 0 }));
    const own = ++count.own;
    const others = await this.write(key, count);
    return { totalHits: own + others, resetTime };
  }

  async decrement(key: string): Promise<void> {
    this.enterWindow();
    const count = this.counts.get(key);
    if (!count || count.own === 0) return;
    count.own--;
    await this.write(key, count);
  }

  async resetKey(key: string): Promise<void> {
    this.enterWindow();
    const count = this.counts.get(key);
    if (!count) return;
    count.own = 0;
    await this.write(key, count);
  }

  private enterWindow(): void {
    const window = Math.floor(Date.now() / this.windowMs);
    // A clock set back a little stays in the window it had reached: counting
    // the last one again from nothing would erase its hits in Redis.
    if (window === this.window || window === this.window - 1) return;
    this.window = window;
    this.counts = new Map();
    this.unsent = new Set();
  }

  /**
   * Try again later. The client's next request may go to another process,
   * which would otherwise not know of its hits here until the window ends.
   */
  private notSent(key: string): void {
    this.unsent.add(key);
    this.resend ??= setTimeout(() => void this.sendUnsent(), RATE_LIMIT_REDIS_RETRY_MS).unref();
  }

  private async sendUnsent(): Promise<void> {
    this.enterWindow();
    for (const key of [...this.unsent]) {
      if (!outage.ready()) break;
      const count = this.counts.get(key);
      if (count) await this.write(key, count);
    }
    this.resend = null;
    const [left] = this.unsent;
    if (left !== undefined) this.notSent(left);
  }

  /** Send what is unsent now; false once Redis does not take it or time is up. */
  async flush(until: number): Promise<boolean> {
    this.enterWindow();
    for (const key of [...this.unsent]) {
      const count = this.counts.get(key);
      if (count) await this.write(key, count, true);
      if (this.unsent.has(key) || performance.now() > until) return false;
    }
    return true;
  }

  /** Tell Redis this process's hits and learn the others', or go by what it
   * last said. Never throws. */
  private async write(key: string, count: Count, now = false): Promise<number> {
    // One command at a time tries a failed Redis again. A connection that has
    // gone silent keeps every command it was given, answered or not.
    const probe = outage.failing;
    if (!now && (!outage.ready() || (probe && probing))) {
      this.notSent(key);
      return count.others;
    }
    if (probe) probing = true;
    const { own } = count;
    // Hashed: keys are client addresses and user ids, which have no business
    // being readable in Redis, and a digest bounds their length.
    const digest = createHash("sha256").update(key).digest("base64url");
    const redisKey = `${this.prefix}${digest}:${this.window}`;
    try {
      const reply = await withRedisTimeout(
        "rate limit",
        () =>
          // Kept a whole window more than needed, for processes whose clocks
          // run behind.
          getRedisProducerConnection().eval(
            WRITE, 1, redisKey, PROCESS_ID, own, this.windowMs * 2,
          ),
        RATE_LIMIT_REDIS_TIMEOUT_MS,
      );
      outage.success();
      // Not when the window has ended meanwhile: the count is another one now.
      if (own === count.own && this.counts.get(key) === count) this.unsent.delete(key);
      // Returned as well as kept: a later request's reply may come first.
      return (count.others = Number(reply));
    } catch (error) {
      redisFailed(error);
      if (this.counts.get(key) === count) this.notSent(key);
      return count.others;
    } finally {
      if (probe) probing = false;
    }
  }
}

/**
 * Give Redis the hits it has not been told of, before this process and its
 * memory of them end. Stops at the first it does not take, and
 * after two seconds, which a shutdown can spare. Never throws.
 */
export async function flushRateLimits(): Promise<void> {
  const until = performance.now() + 2_000;
  for (const store of stores) if (!(await store.flush(until))) return;
}

/**
 * express-rate-limit, counting in Redis when it is in use. `name` keeps the
 * limiter's counts apart from every other limiter's there, so it must be
 * unique and stay the same between releases (rateLimiter.test.ts checks the
 * names in use).
 */
export function rateLimiter(name: string, options: Partial<Options>): RequestHandler {
  return rateLimit({
    ...options,
    store: redisEnabled() ? new SharedStore(name) : new MemoryStore(),
  });
}
