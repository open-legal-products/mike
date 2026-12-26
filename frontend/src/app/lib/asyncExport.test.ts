import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// runUserExport drives the three durable-export wrappers, so swap the API
// module for hoisted spies the tests can re-use across a vi.resetModules()
// (the poll-interval case re-imports the module under test).
const { startUserExportMock, getUserExportStatusMock, downloadUserExportMock } =
    vi.hoisted(() => ({
        startUserExportMock: vi.fn(),
        getUserExportStatusMock: vi.fn(),
        downloadUserExportMock: vi.fn(),
    }));
vi.mock("@/app/lib/mikeApi", () => ({
    startUserExport: startUserExportMock,
    getUserExportStatus: getUserExportStatusMock,
    downloadUserExport: downloadUserExportMock,
}));

import { runUserExport, runUserExportParts } from "./asyncExport";

beforeEach(() => {
    startUserExportMock.mockResolvedValue({ export_id: "exp-1" });
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
});

describe("runUserExport", () => {
    it("schedules the job, polls past pending, then downloads the artifact", async () => {
        const downloaded = new Blob(["csv-bytes"]);
        getUserExportStatusMock
            .mockResolvedValueOnce({ status: "pending" })
            .mockResolvedValueOnce({ status: "done", filename: "status.csv" });
        downloadUserExportMock.mockResolvedValue({
            blob: downloaded,
            filename: "download.csv",
        });

        const { blob, filename } = await runUserExport("audit-csv", {
            q: "agreement",
        });

        expect(startUserExportMock).toHaveBeenCalledWith("audit-csv", {
            q: "agreement",
        });
        expect(getUserExportStatusMock).toHaveBeenCalledTimes(2);
        expect(getUserExportStatusMock).toHaveBeenLastCalledWith("exp-1");
        expect(downloadUserExportMock).toHaveBeenCalledWith("exp-1");
        // The download's own content-disposition wins over the status record.
        expect(filename).toBe("download.csv");
        expect(blob).toBe(downloaded);
    });

    it("falls back to the status filename when the download omits one", async () => {
        getUserExportStatusMock.mockResolvedValue({
            status: "done",
            filename: "status.csv",
        });
        downloadUserExportMock.mockResolvedValue({
            blob: new Blob(["z"]),
            filename: null,
        });

        // No params: whole-account exports pass nothing through.
        await expect(runUserExport("account")).resolves.toMatchObject({
            filename: "status.csv",
        });
        expect(startUserExportMock).toHaveBeenCalledWith("account", undefined);
    });

    it("keeps a null filename when neither half of the flow supplies one", async () => {
        getUserExportStatusMock.mockResolvedValue({
            status: "done",
            filename: null,
        });
        downloadUserExportMock.mockResolvedValue({
            blob: new Blob(["z"]),
            filename: null,
        });

        await expect(runUserExport("chats")).resolves.toMatchObject({
            filename: null,
        });
    });

    it("throws without downloading when the backend build fails", async () => {
        getUserExportStatusMock.mockResolvedValue({ status: "failed" });

        await expect(runUserExport("documents-zip")).rejects.toThrow(
            "Export build failed",
        );
        expect(downloadUserExportMock).not.toHaveBeenCalled();
    });

    it("gives up after the poll limit instead of polling forever", async () => {
        getUserExportStatusMock.mockResolvedValue({ status: "pending" });

        await expect(runUserExport("tabular-reviews")).rejects.toThrow(
            "Export timed out",
        );
        expect(getUserExportStatusMock).toHaveBeenCalledTimes(150);
        expect(downloadUserExportMock).not.toHaveBeenCalled();
    });

    it("polls at the interactive 2s rate outside the test environment", async () => {
        getUserExportStatusMock.mockResolvedValue({
            status: "done",
            filename: "slow.csv",
        });
        downloadUserExportMock.mockResolvedValue({
            blob: new Blob(["z"]),
            filename: null,
        });

        // POLL_MS is picked at module load, so re-evaluate the module with a
        // non-test NODE_ENV to exercise the interactive interval.
        vi.resetModules();
        vi.stubEnv("NODE_ENV", "production");
        const { runUserExport: runProdExport } = await import("./asyncExport");
        vi.useFakeTimers();

        const pending = runProdExport("account");
        await vi.advanceTimersByTimeAsync(1999);
        expect(getUserExportStatusMock).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toMatchObject({ filename: "slow.csv" });
    });
});

describe("runUserExportParts", () => {
    it("hands over each part before fetching the next", async () => {
        getUserExportStatusMock.mockResolvedValue({
            status: "done",
            filename: "a-part-1-of-2.zip",
            parts: [
                { part: 1, filename: "a-part-1-of-2.zip", size_bytes: 1 },
                { part: 2, filename: "a-part-2-of-2.zip", size_bytes: 1 },
            ],
        });
        const order: string[] = [];
        downloadUserExportMock.mockImplementation(async (_id: string, part: number) => {
            order.push(`fetch ${part}`);
            return { blob: new Blob([String(part)]), filename: null };
        });

        const count = await runUserExportParts("everything-zip", { workspace: "personal" }, (part) =>
            order.push(`save ${part.filename} (${part.part}/${part.parts})`),
        );

        expect(count).toBe(2);
        expect(startUserExportMock).toHaveBeenCalledWith("everything-zip", { workspace: "personal" });
        expect(order).toEqual([
            "fetch 1",
            "save a-part-1-of-2.zip (1/2)",
            "fetch 2",
            "save a-part-2-of-2.zip (2/2)",
        ]);
    });

    it("downloads a finished export that lists no parts as one file", async () => {
        getUserExportStatusMock.mockResolvedValue({ status: "done", filename: "status.zip" });
        downloadUserExportMock.mockResolvedValue({ blob: new Blob(["x"]), filename: null });
        const saved: Array<string | null> = [];
        await runUserExportParts("everything-zip", undefined, (part) => saved.push(part.filename));
        expect(downloadUserExportMock).toHaveBeenCalledWith("exp-1");
        expect(saved).toEqual(["status.zip"]);
    });
});
