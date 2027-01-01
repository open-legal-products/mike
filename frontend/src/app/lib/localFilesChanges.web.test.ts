import { describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ getLocalFilesRevisions: vi.fn() }));
vi.mock("./mikeApi", () => api);

import { subscribeLocalFileChanges } from "./localFilesChanges";

describe("the web app and changes on disk", () => {
    it("never asks: its documents are not files in a folder", () => {
        const listener = vi.fn();
        const stop = subscribeLocalFileChanges("library", listener);
        stop();
        expect(api.getLocalFilesRevisions).not.toHaveBeenCalled();
        expect(listener).not.toHaveBeenCalled();
    });
});
