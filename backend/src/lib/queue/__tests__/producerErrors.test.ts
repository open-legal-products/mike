import { afterAll, expect, it, vi } from "vitest";

// MIKE-BACKEND-42 on the producer side. During a Redis outage BullMQ
// forwards every failed reconnect of the producer connection to the
// extraction Queue (RedisConnection.handleClientError -> QueueBase.emit); a
// Queue with no 'error' listener prints each one through console.error, and
// the console bridge filed them as "Failure in maintenance.cells /
// application / ECONNREFUSED" at error level. With a listener, the outage is
// the same one warning the consumer side files.
const mocks = vi.hoisted(() => {
    process.env.REDIS_URL = "redis://127.0.0.1:6397";
    process.env.REDIS_PRODUCER_TIMEOUT_MS = "300";
    return { reportError: vi.fn() };
});
vi.mock("../../observability/sentry", async (load) => ({
    ...(await load<typeof import("../../observability/sentry")>()),
    reportError: mocks.reportError,
}));

import { closeRedisConnection, getRedisProducerConnection } from "../connection";
import { closeExtractionQueue, getExtractionQueue } from "../extractionQueue";
import { diagnosticErrorTags } from "../../observability/sentryPrivacy";

afterAll(async () => {
    await Promise.race([
        Promise.all([closeExtractionQueue(), closeRedisConnection()]).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 1_000)),
    ]);
    vi.restoreAllMocks();
});

const reportsOfKind = (kind: string) =>
    mocks.reportError.mock.calls.filter(
        ([error]) => diagnosticErrorTags(error).error_kind === kind,
    );

it("files one outage warning for a real producer Queue and prints no raw Redis error", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});

    const queue = getExtractionQueue();
    // Count failed reconnects on the client, not the Queue: a test listener
    // on the Queue would itself suppress BullMQ's console.error fallback.
    const failedAttempts: Error[] = [];
    getRedisProducerConnection().on("error", (error) => failedAttempts.push(error));

    // Several failed reconnects reached the Queue.
    await vi.waitFor(() => expect(failedAttempts.length).toBeGreaterThanOrEqual(2), {
        timeout: 8_000,
    });

    // No raw Redis error reached the console bridge.
    const rawRedis = consoleError.mock.calls.filter((args) =>
        args.some((arg) => arg instanceof Error && /ECONNREFUSED/.test(arg.message)),
    );
    expect(rawRedis).toHaveLength(0);

    const outage = reportsOfKind("queue.connection_lost");
    expect(outage).toHaveLength(1);
    expect(diagnosticErrorTags(outage[0][0]).failure_code).toBe("ECONNREFUSED");
    expect(outage[0][1]).toEqual({
        level: "warning",
        tags: { component: "queue", stage: "connection", queue: "tabular-extraction" },
    });
    expect(reportsOfKind("queue.producer_error")).toHaveLength(0);

    // A producer defect (not a lost connection) is an error-level report.
    queue.emit("error", new Error("Unexpected reply from Redis"));
    const defects = reportsOfKind("queue.producer_error");
    expect(defects).toHaveLength(1);
    expect(defects[0][1]).toEqual({
        level: "error",
        tags: { component: "queue", stage: "producer", queue: "tabular-extraction" },
    });
    expect(reportsOfKind("queue.connection_lost")).toHaveLength(1);

    // The producer connection coming back closes the outage even in a
    // process with no Worker (so no consumer connection).
    getRedisProducerConnection().emit("ready");
    expect(consoleLog).toHaveBeenCalledWith(
        expect.stringMatching(/^\[queue\] redis recovered after \d+ consecutive failure\(s\)$/),
    );
});
