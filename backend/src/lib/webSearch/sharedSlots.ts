import { createHash } from "node:crypto";

import { redisEnabled } from "../dbq/driver";
import { createPollFailureGate } from "../observability/pollFailureGate";
import { log } from "../log";
import {
    getRedisProducerConnection,
    waitForRedisProducer,
    withRedisTimeout,
} from "../queue/connection";

// The time each search service is next free, shared by every process that uses
// the same key. Without it each API replica and worker paces only itself, and
// together they exceed a quota that belongs to the key.

const KEY_PREFIX = "mike:search-slot:";
/** How long a search may wait to learn its turn before pacing locally. */
const TIMEOUT_MS = 500;
/**
 * How late the answer may be. The wait it gives runs from when Redis wrote it,
 * so a search goes out that much late and the next one, booked by the same
 * clock, too soon after it. Services are spaced this much wider than their
 * limit (requestSpacingMs), so up to here that does no harm.
 */
const MAX_REPLY_MS = 100;
/** After a failure, how long searches pace locally instead of each waiting. */
const RETRY_MS = 5_000;

// By Redis's clock, so that processes whose clocks differ agree. A turn too far
// away is not taken: nobody would use it, and it would delay everybody after.
const RESERVE = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local wait = math.max(tonumber(ARGV[3]), tonumber(redis.call('GET', KEYS[1]) or '0') - now)
if wait > tonumber(ARGV[2]) then return -1 end
local busy = wait + tonumber(ARGV[1])
redis.call('SET', KEYS[1], string.format('%.0f', now + busy), 'PX', busy)
return wait
`;

const outage = createPollFailureGate({
    label: "[web-search] redis",
    baseDelayMs: RETRY_MS,
    maxDelayMs: RETRY_MS,
});

/**
 * Take the next turn at a service, `notBeforeMs` from now at the earliest: how
 * many milliseconds away it is, "full" when that is more than `maxWaitMs`, or null when Redis is not in use or did
 * not answer and the caller must pace itself. Never throws.
 */
export async function reserveSharedSlot(
    slotKey: string,
    spacingMs: number,
    maxWaitMs: number,
    notBeforeMs = 0,
): Promise<number | "full" | null> {
    if (!redisEnabled() || !outage.ready()) return null;
    // The slot key is a provider's API key; Redis is told only its digest.
    const key = KEY_PREFIX + createHash("sha256").update(slotKey).digest("base64url");
    const deadline = performance.now() + TIMEOUT_MS;
    try {
        // A connection still being made refuses commands, and a process's
        // first search is what makes it.
        if (!(await waitForRedisProducer(TIMEOUT_MS))) {
            throw new Error("Redis did not accept a connection in time");
        }
        for (;;) {
            const asked = performance.now();
            const wait = Number(
                await withRedisTimeout(
                    "search slot",
                    () => getRedisProducerConnection().eval(
                        RESERVE, 1, key, spacingMs, maxWaitMs, notBeforeMs,
                    ),
                    Math.max(1, deadline - asked),
                ),
            );
            // A turn heard of too late is left unused, and another taken.
            if (wait >= 0 && performance.now() - asked > MAX_REPLY_MS) continue;
            outage.success();
            return wait < 0 ? "full" : wait;
        }
    } catch (error) {
        // An unreachable Redis is reported by the queue listeners.
        if (outage.failure(error).report) {
            log.warn("web-search", "pacing searches in this process until Redis answers again", error);
        }
        return null;
    }
}
