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

    // A list opened in a tab that is not in view loads, and is looked at
    // later. What changed in between was seen by no check.
    it("has the lists ask again when the page was not in view for the first look", async () => {
        api.getLocalFilesRevisions.mockResolvedValue(answer("a.1"));
        const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
        const listener = vi.fn();
        const stop = subscribeLocalFileChanges("library", listener);
        await tick();
        expect(api.getLocalFilesRevisions).not.toHaveBeenCalled();

        visibility.mockReturnValue("visible");
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(0);
        expect(listener).toHaveBeenCalledTimes(1);
        // Once, and then only for changes.
        await tick();
        expect(listener).toHaveBeenCalledTimes(1);
        visibility.mockRestore();
        stop();
    });

    describe("an answer that does not come", () => {
        const unanswered = () => {
            let resolve: (revisions: unknown) => void = () => {};
            let reject: (reason: unknown) => void = () => {};
            const promise = new Promise((yes, no) => {
                resolve = yes;
                reject = no;
            });
            return { promise, resolve, reject };
        };
        const signalOf = (call: number) =>
            api.getLocalFilesRevisions.mock.calls[call][0] as AbortSignal;

        it("is given up on, so the folders are asked about again", async () => {
            const first = unanswered();
            api.getLocalFilesRevisions.mockReturnValueOnce(first.promise);
            api.getLocalFilesRevisions.mockResolvedValue(answer("a.1"));
            const listener = vi.fn();
            const stop = subscribeLocalFileChanges("library", listener);
            // Nothing else is asked while it may still answer.
            await vi.advanceTimersByTimeAsync(8_000);
            expect(api.getLocalFilesRevisions).toHaveBeenCalledTimes(1);
            expect(signalOf(0).aborted).toBe(false);

            await vi.advanceTimersByTimeAsync(2_000);
            expect(signalOf(0).aborted).toBe(true);
            await tick();
            expect(api.getLocalFilesRevisions.mock.calls.length).toBeGreaterThan(1);
            // The first answer came late, so the list asks again.
            expect(listener).toHaveBeenCalledTimes(1);

            // What was given up on says nothing when it does answer.
            first.resolve(answer("a.0"));
            await tick();
            expect(listener).toHaveBeenCalledTimes(1);
            stop();
        });

        it("is given up on after the first has come, and changes are still told", async () => {
            api.getLocalFilesRevisions.mockResolvedValueOnce(answer("a.0", { p1: "a.0" }));
            const library = vi.fn();
            const project = vi.fn();
            const stop = [
                subscribeLocalFileChanges("library", library),
                subscribeLocalFileChanges({ project: "p1" }, project),
            ];
            await vi.advanceTimersByTimeAsync(0);
            api.getLocalFilesRevisions.mockReturnValueOnce(unanswered().promise);
            api.getLocalFilesRevisions.mockResolvedValue(answer("a.1", { p1: "a.0" }));
            await tick();
            await vi.advanceTimersByTimeAsync(10_000);
            await tick();
            // Only what changed is told: there was something to compare with.
            expect(library).toHaveBeenCalledTimes(1);
            expect(project).not.toHaveBeenCalled();
            for (const end of stop) end();
        });

        it("is let go of when the listening stops, and does not hold up the next listener", async () => {
            const first = unanswered();
            api.getLocalFilesRevisions.mockReturnValueOnce(first.promise);
            api.getLocalFilesRevisions.mockResolvedValue(answer("a.1"));
            subscribeLocalFileChanges("library", vi.fn())();
            expect(signalOf(0).aborted).toBe(true);

            const listener = vi.fn();
            const stop = subscribeLocalFileChanges("library", listener);
            await vi.advanceTimersByTimeAsync(0);
            expect(api.getLocalFilesRevisions).toHaveBeenCalledTimes(2);

            // Its time running out changes nothing for the listener there now,
            // and its answer is not theirs to be compared with.
            await vi.advanceTimersByTimeAsync(10_000);
            expect(listener).not.toHaveBeenCalled();
            first.resolve(answer("a.0"));
            await tick();
            expect(listener).not.toHaveBeenCalled();
            stop();
        });

        it("does not make the next listener's first answer a late one when it fails after the listening stopped", async () => {
            const first = unanswered();
            api.getLocalFilesRevisions.mockReturnValueOnce(first.promise);
            api.getLocalFilesRevisions.mockResolvedValue(answer("a.1"));
            subscribeLocalFileChanges("library", vi.fn())();

            const second = unanswered();
            api.getLocalFilesRevisions.mockReturnValueOnce(second.promise);
            const listener = vi.fn();
            const stop = subscribeLocalFileChanges("library", listener);
            first.reject(new Error("aborted"));
            await vi.advanceTimersByTimeAsync(0);
            second.resolve(answer("a.1"));
            await vi.advanceTimersByTimeAsync(0);
            expect(listener).not.toHaveBeenCalled();
            stop();
        });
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
