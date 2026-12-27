import { describe, expect, it, vi } from "vitest";
import type { DocEditReplay } from "@mike/contracts";
import {
    announceDocEditAdopted,
    announceDocRevisionsResolved,
    offerDocEdit,
    onDocEditAdopted,
    onDocRevisionsResolved,
    registerLiveDocx,
    type DocEditOffer,
} from "./docxLiveEdit";

const replay: DocEditReplay = {
    base_sha256: "a", result_sha256: "b", author: "Reader", text_digest: "d",
    steps: [{ op: "delete_paragraph", para: 0 }],
};
const offer = (documentId: string, versionId = "v2"): DocEditOffer => ({
    documentId, versionId, versionNumber: 2, replay, revisionIds: [],
});

describe("offerDocEdit", () => {
    it("reaches only the editors that have the document open", async () => {
        const mine = vi.fn().mockResolvedValue(true);
        const other = vi.fn().mockResolvedValue(true);
        const close = [registerLiveDocx("doc-1", mine), registerLiveDocx("doc-2", other)];

        await expect(offerDocEdit(offer("doc-1"))).resolves.toBe(true);
        expect(mine).toHaveBeenCalledWith(offer("doc-1"));
        expect(other).not.toHaveBeenCalled();
        close.forEach((unregister) => unregister());
    });

    it("answers false with no editor open, when all decline, or once they have closed", async () => {
        await expect(offerDocEdit(offer("nobody"))).resolves.toBe(false);
        const declines = vi.fn().mockResolvedValue(false);
        const unregister = registerLiveDocx("doc-3", declines);
        await expect(offerDocEdit(offer("doc-3"))).resolves.toBe(false);
        unregister();
        await expect(offerDocEdit(offer("doc-3"))).resolves.toBe(false);
        expect(declines).toHaveBeenCalledOnce();
    });

    it("treats an editor that throws as one that declined", async () => {
        const unregister = registerLiveDocx("doc-4", vi.fn().mockRejectedValue(new Error("editor gone")));
        const took = registerLiveDocx("doc-4", vi.fn().mockResolvedValue(true));
        await expect(offerDocEdit(offer("doc-4"))).resolves.toBe(true);
        unregister();
        took();
    });

    it("runs a document's offers one at a time, in the order they arrived", async () => {
        // The second edit of a turn is made against the result of the first.
        const order: string[] = [];
        let release!: () => void;
        const unregister = registerLiveDocx("doc-5", async ({ versionId }) => {
            order.push(`start ${versionId}`);
            if (versionId === "first") await new Promise<void>((resolve) => { release = resolve; });
            order.push(`end ${versionId}`);
            return true;
        });
        const first = offerDocEdit(offer("doc-5", "first"));
        const second = offerDocEdit(offer("doc-5", "second"));
        await Promise.resolve();
        await Promise.resolve();
        expect(order).toEqual(["start first"]);
        release();
        await Promise.all([first, second]);
        expect(order).toEqual(["start first", "end first", "start second", "end second"]);
        unregister();
    });

    it("skips an edit that has nothing to replay", async () => {
        const editor = vi.fn().mockResolvedValue(true);
        const unregister = registerLiveDocx("doc-6", editor);
        await expect(offerDocEdit({ ...offer("doc-6"), replay: { ...replay, steps: [] } })).resolves.toBe(false);
        expect(editor).not.toHaveBeenCalled();
        unregister();
    });
});

describe("onDocEditAdopted", () => {
    it("tells every listener which view moved to which version, until it unsubscribes", () => {
        const first = vi.fn();
        const second = vi.fn();
        const stop = onDocEditAdopted(first);
        const stopSecond = onDocEditAdopted(second);
        const adoption = { documentId: "doc-1", fromVersionId: "v1", versionId: "v2", versionNumber: 2 };

        announceDocEditAdopted(adoption);
        stop();
        announceDocEditAdopted({ ...adoption, versionId: "v3" });

        expect(first.mock.calls).toEqual([[adoption]]);
        expect(second).toHaveBeenCalledTimes(2);
        stopSecond();
    });
});

describe("announceDocRevisionsResolved", () => {
    it("tells every listener which revisions the reader decided, until it stops listening", () => {
        const first = vi.fn();
        const second = vi.fn();
        const stop = onDocRevisionsResolved(first);
        const stopSecond = onDocRevisionsResolved(second);
        const resolution = { documentId: "doc-1", ids: ["4", "3"], verb: "reject" as const };

        announceDocRevisionsResolved(resolution);
        stop();
        announceDocRevisionsResolved(resolution);
        stopSecond();

        expect(first).toHaveBeenCalledExactlyOnceWith(resolution);
        expect(second).toHaveBeenCalledTimes(2);
    });

    it("says nothing when no revision was decided", () => {
        const listener = vi.fn();
        const stop = onDocRevisionsResolved(listener);
        announceDocRevisionsResolved({ documentId: "doc-1", ids: [], verb: "accept" });
        stop();
        expect(listener).not.toHaveBeenCalled();
    });
});
