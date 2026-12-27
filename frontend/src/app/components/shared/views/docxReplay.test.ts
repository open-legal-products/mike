// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createServerAutomationHost } from "@docx-editor.dev/core/automation";
import { openHeadlessDocument, revisionItemsOf } from "@docx-editor.dev/core/store";
import type { Editor } from "@docx-editor.dev/core/contracts/editor";
import type { DocEditReplay } from "@mike/contracts";
import recorded from "../../../../../../packages/contracts/fixtures/doc-edit-replay.json";

/**
 * The replayer run against the real engine. A browser host borrows a mounted
 * editor; here a headless host over the same bytes stands in for it, since
 * both answer the operations identically. The steps are the ones the backend
 * logged for this document (its docxEditEngine test keeps the fixture honest),
 * so this is the server's edit made a second time, in "the editor".
 */
const live = vi.hoisted(() => ({ host: null as unknown }));
vi.mock("@docx-editor.dev/core/editor", () => ({ createBrowserAutomationHost: () => live.host }));
import { replayDocEdit } from "./docxReplay";

type Host = Extract<ReturnType<typeof createServerAutomationHost>, { ok: true }>["host"];

const replay: DocEditReplay = {
    base_sha256: "", result_sha256: "", author: recorded.author, text_digest: recorded.text_digest,
    steps: recorded.steps as DocEditReplay["steps"],
};

function open() {
    const opened = createServerAutomationHost(Uint8Array.from(Buffer.from(recorded.source, "base64")));
    if (!opened.ok) throw new Error("fixture refused");
    const host: Host = opened.host;
    // The editor lists revisions from its live tree; this reads the same model back from the session's bytes.
    const getReviewItems = () => {
        const saved = host.save();
        if (!saved.ok) return [];
        const reopened = openHeadlessDocument(saved.bytes);
        if (!reopened.ok) return [];
        return revisionItemsOf(reopened.view.part()).map((item) => ({ kind: "revision", item }));
    };
    const editor = { getReviewItems, exec: vi.fn(() => ({ ok: true })) };
    live.host = { ...host, execute: host.execute.bind(host), dispose: vi.fn() };
    const bodyText = () => {
        const [document] = host.execute({ operations: [{ op: "getDocument" }] }).results;
        if (document.status !== "ok" || document.value.kind !== "handle") throw new Error("no document");
        const [body] = host.execute({ operations: [{ op: "getBody", document: document.value.handle }] }).results;
        if (body.status !== "ok" || body.value.kind !== "handle") throw new Error("no body");
        const [text] = host.execute({ operations: [{ op: "getText", target: body.value.handle, projection: "allMarkup" }] }).results;
        return text.status === "ok" && text.value.kind === "text" ? text.value.text : "";
    };
    return { host, editor, bodyText, asEditor: editor as unknown as Editor };
}

beforeEach(() => { live.host = null; });

describe("replayDocEdit", () => {
    it("makes the server's edit in the editor session, with the server's revision ids", async () => {
        const session = open();
        const before = session.bodyText();

        await expect(replayDocEdit(session.asEditor, replay, recorded.revision_ids)).resolves.toBe(true);

        const text = session.bodyText();
        expect(text).not.toBe(before);
        expect(text).toContain("Each party keeps the other's information confidential.");
        const ids = session.editor.getReviewItems().flatMap(({ item }) => item.addresses.map((address) => address.id));
        expect([...ids].sort()).toEqual([...recorded.revision_ids].sort());
        // Nothing to take back.
        expect(session.editor.exec).not.toHaveBeenCalled();
    });

    it("leaves the reader's tracking mode as it found it", async () => {
        const session = open();
        await replayDocEdit(session.asEditor, replay, recorded.revision_ids);

        const [mode] = session.host.execute({ operations: [{ op: "getChangeTrackingMode" }] }).results;
        expect(mode.status === "ok" && mode.value.kind === "text" && mode.value.text).toBe("Off");
    });

    // This stand-in has no history, so its undo restores nothing: the
    // replayer notices the document is still changed and says so by throwing.
    it("undoes each write, and only those, when the result does not read as the server's does", async () => {
        const session = open();

        await expect(
            replayDocEdit(session.asEditor, { ...replay, text_digest: "0".repeat(64) }, recorded.revision_ids),
        ).rejects.toThrow("could not be undone");

        // One undo per step: the tracking-mode switches are not history entries,
        // and an extra undo would take back an edit of the reader's own.
        expect(session.editor.exec.mock.calls).toEqual(replay.steps.map(() => [{ type: "undo" }]));
    });

    it("refuses a result that lacks a revision the cards name", async () => {
        const session = open();

        await expect(
            replayDocEdit(session.asEditor, replay, [...recorded.revision_ids, "999"]),
        ).rejects.toThrow("could not be undone");
        expect(session.editor.exec).toHaveBeenCalledTimes(replay.steps.length);
    });

    it("reports false once an undo has put the document back", async () => {
        const session = open();
        const before = session.bodyText();
        // An editor whose undo works: stand in for it by answering the earlier text afterwards.
        const original = (live.host as Host).execute;
        let undone = false;
        session.editor.exec.mockImplementation(() => { undone = true; return { ok: true }; });
        (live.host as { execute: Host["execute"] }).execute = (batch) => {
            const response = original(batch);
            const [operation] = batch.operations;
            if (!undone || operation.op !== "getText") return response;
            return { ...response, results: [{ status: "ok", value: { kind: "text", text: before } }] };
        };

        await expect(
            replayDocEdit(session.asEditor, { ...replay, text_digest: "0".repeat(64) }, recorded.revision_ids),
        ).resolves.toBe(false);
    });

    it("refuses steps that do not fit the open document, and takes back what it had written", async () => {
        const session = open();
        // The document already carries the edit: the same steps now run into its own revisions.
        await replayDocEdit(session.asEditor, replay, recorded.revision_ids);
        session.editor.exec.mockClear();

        await expect(replayDocEdit(session.asEditor, replay, recorded.revision_ids)).resolves.toBe(false);
        // The first step was refused before anything was written.
        expect(session.editor.exec).not.toHaveBeenCalled();
    });

    it("runs as one undo step where the editor groups history", async () => {
        const session = open();
        const group = { end: vi.fn() };
        const finish = vi.fn();
        const grouped = vi.fn((batch: Parameters<Host["execute"]>[0]) => session.host.execute(batch));
        live.host = { ...(live.host as object), beginHistoryGroupRun: () => ({ execute: grouped, finish }) };
        const editor = { ...session.editor, beginHistoryGroup: () => group } as unknown as Editor;

        await expect(
            replayDocEdit(editor, { ...replay, text_digest: "0".repeat(64) }, recorded.revision_ids),
        ).rejects.toThrow("could not be undone");

        expect(grouped).toHaveBeenCalled();
        expect(finish).toHaveBeenCalled();
        expect(group.end).toHaveBeenCalled();
        // One gesture, so one undo takes all of it back.
        expect(session.editor.exec).toHaveBeenCalledTimes(1);
    });

    it("answers false for an edit with no steps", async () => {
        const session = open();
        await expect(replayDocEdit(session.asEditor, { ...replay, steps: [] }, [])).resolves.toBe(false);
    });
});
