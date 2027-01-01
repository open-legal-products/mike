import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ getLocalFilesRevisions: vi.fn() }));
vi.mock("./mikeApi", () => api);
vi.mock("./target", () => ({ DESKTOP: true }));

import { subscribeLocalFileChanges } from "./localFilesChanges";

const answer = (library: string, projects: Record<string, string> = {}) => ({ library, projects });
const tick = () => vi.advanceTimersByTimeAsync(2_000);

beforeEach(() => {
    vi.useFakeTimers();
    api.getLocalFilesRevisions.mockReset();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("changes made on disk", () => {
    it("tells the list for the folder that changed, and no other", async () => {
        api.getLocalFilesRevisions.mockResolvedValue(answer("a.0", { p1: "a.0", p2: "a.0" }));
        const library = vi.fn();
        const first = vi.fn();
        const second = vi.fn();
        const stop = [
            subscribeLocalFileChanges("library", library),
            subscribeLocalFileChanges({ project: "p1" }, first),
            subscribeLocalFileChanges({ project: "p2" }, second),
        ];
        await vi.advanceTimersByTimeAsync(0);
        // Where things stand when the page opened is not a change.
        expect(library).not.toHaveBeenCalled();

        api.getLocalFilesRevisions.mockResolvedValue(answer("a.0", { p1: "a.1", p2: "a.0" }));
        await tick();
        expect(first).toHaveBeenCalledTimes(1);
        expect(second).not.toHaveBeenCalled();
        expect(library).not.toHaveBeenCalled();

        api.getLocalFilesRevisions.mockResolvedValue(answer("a.1", { p1: "a.1", p2: "a.0" }));
        await tick();
        expect(library).toHaveBeenCalledTimes(1);
        expect(first).toHaveBeenCalledTimes(1);
        for (const end of stop) end();
    });

    it("hears a project whose folder was first read after the page opened", async () => {
        api.getLocalFilesRevisions.mockResolvedValue(answer("a.0"));
        const listener = vi.fn();
        const stop = subscribeLocalFileChanges({ project: "new" }, listener);
        await vi.advanceTimersByTimeAsync(0);
        api.getLocalFilesRevisions.mockResolvedValue(answer("a.0", { new: "a.1" }));
        await tick();
        expect(listener).toHaveBeenCalledTimes(1);
        stop();
    });

    // The page's lists were loaded, and the first look at the folders did
    // not come back. Whatever changed before a look did was told to no one,
    // and later looks see no difference: so the first answer, when it is
    // late, has every list ask again.
    it("has the lists ask again when the first answer comes late", async () => {
        api.getLocalFilesRevisions.mockRejectedValueOnce(new Error("not yet"));
        api.getLocalFilesRevisions.mockResolvedValue(answer("a.1", { p1: "a.0" }));
        const library = vi.fn();
        const project = vi.fn();
        const stop = [
            subscribeLocalFileChanges("library", library),
            subscribeLocalFileChanges({ project: "p1" }, project),
        ];
        await vi.advanceTimersByTimeAsync(0);
        expect(library).not.toHaveBeenCalled();

        await tick();
        expect(library).toHaveBeenCalledTimes(1);
        expect(project).toHaveBeenCalledTimes(1);

        // From here on it is told of changes as ever, and of nothing else.
        await tick();
        expect(library).toHaveBeenCalledTimes(1);
        api.getLocalFilesRevisions.mockResolvedValue(answer("a.2", { p1: "a.0" }));
        await tick();
        expect(library).toHaveBeenCalledTimes(2);
        expect(project).toHaveBeenCalledTimes(1);
        for (const end of stop) end();
    });

    it("stops asking once nothing listens", async () => {
        api.getLocalFilesRevisions.mockResolvedValue(answer("a.0"));
        const stop = subscribeLocalFileChanges("library", vi.fn());
        await vi.advanceTimersByTimeAsync(0);
        const asked = api.getLocalFilesRevisions.mock.calls.length;
        stop();
        await tick();
        await tick();
        expect(api.getLocalFilesRevisions).toHaveBeenCalledTimes(asked);
    });

    it("keeps asking after a failed check, without telling anyone", async () => {
        api.getLocalFilesRevisions.mockResolvedValue(answer("a.0"));
        const listener = vi.fn();
        const stop = subscribeLocalFileChanges("library", listener);
        await vi.advanceTimersByTimeAsync(0);
        api.getLocalFilesRevisions.mockRejectedValue(new Error("starting"));
        await tick();
        expect(listener).not.toHaveBeenCalled();
        api.getLocalFilesRevisions.mockResolvedValue(answer("b.0"));
        await tick();
        expect(listener).toHaveBeenCalledTimes(1);
        stop();
    });

    it("asks at once when the page is shown again", async () => {
        api.getLocalFilesRevisions.mockResolvedValue(answer("a.0"));
        const listener = vi.fn();
        const stop = subscribeLocalFileChanges("library", listener);
        await vi.advanceTimersByTimeAsync(0);
        const asked = api.getLocalFilesRevisions.mock.calls.length;
        const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(0);
        expect(api.getLocalFilesRevisions).toHaveBeenCalledTimes(asked);
        visibility.mockReturnValue("visible");
        api.getLocalFilesRevisions.mockResolvedValue(answer("a.1"));
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(0);
        expect(api.getLocalFilesRevisions).toHaveBeenCalledTimes(asked + 1);
        expect(listener).toHaveBeenCalledTimes(1);
        visibility.mockRestore();
        stop();
    });

    it("keeps asking while another list of the same folder still listens", async () => {
        api.getLocalFilesRevisions.mockResolvedValue(answer("a.0"));
        const first = vi.fn();
        const second = vi.fn();
        const stopFirst = subscribeLocalFileChanges("library", first);
        const stopSecond = subscribeLocalFileChanges("library", second);
        await vi.advanceTimersByTimeAsync(0);
        stopFirst();
        api.getLocalFilesRevisions.mockResolvedValue(answer("a.1"));
        await tick();
        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledTimes(1);
        stopSecond();
    });

    it("starts nothing where there is no page", async () => {
        vi.stubGlobal("window", undefined);
        try {
            const stop = subscribeLocalFileChanges("library", vi.fn());
            await tick();
            stop();
        } finally {
            vi.unstubAllGlobals();
        }
        expect(api.getLocalFilesRevisions).not.toHaveBeenCalled();
    });

    it("does not ask while the page is hidden", async () => {
        api.getLocalFilesRevisions.mockResolvedValue(answer("a.0"));
        const stop = subscribeLocalFileChanges("library", vi.fn());
        await vi.advanceTimersByTimeAsync(0);
        const asked = api.getLocalFilesRevisions.mock.calls.length;
        const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
        await tick();
        expect(api.getLocalFilesRevisions).toHaveBeenCalledTimes(asked);
        visibility.mockRestore();
        stop();
    });
});
