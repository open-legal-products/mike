import { beforeEach, describe, expect, it, vi } from "vitest";

const logger = vi.hoisted(() => ({ logEvent: vi.fn() }));
vi.mock("../../log", () => logger);

describe("reportSearchBackendFailure", () => {
    beforeEach(() => {
        vi.resetModules();
        logger.logEvent.mockReset();
    });

    it("logs each kind of failure once per process, with no query or results", async () => {
        const { reportSearchBackendFailure } = await import("../failureReport.js");
        const details = { backend: "duckduckgo", libraryVersion: "2.2.7" };

        reportSearchBackendFailure("blocked", details);
        reportSearchBackendFailure("blocked", details);
        reportSearchBackendFailure("network", details);

        expect(logger.logEvent).toHaveBeenCalledTimes(2);
        expect(logger.logEvent).toHaveBeenNthCalledWith(
            1,
            "warn",
            "web_search",
            "search backend failed",
            { backend: "duckduckgo", failure_kind: "blocked", library_version: "2.2.7" },
        );
        expect(logger.logEvent.mock.calls[1]?.[3]).toMatchObject({ failure_kind: "network" });
    });
});
