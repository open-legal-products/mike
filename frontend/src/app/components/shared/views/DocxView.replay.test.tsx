import { useEffect, useRef } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHash, webcrypto } from "node:crypto";
import type { DocEditReplay } from "@mike/contracts";
import { authenticatedFetch } from "@/app/lib/authEvents";
import { offerDocEdit, onDocEditAdopted, onDocRevisionsResolved } from "@/app/lib/docxLiveEdit";
import type { DocxRendererProps } from "./DocxRenderer.types";
import { DocxView } from "./DocxView";

const exportDocx = vi.hoisted(() => vi.fn());
const replayEdit = vi.hoisted(() => vi.fn());
const replaceVersion = vi.hoisted(() => vi.fn());
/** The mounted renderer's change callback, as the editor would fire it mid-replay. */
const notifyChange = vi.hoisted(() => ({ current: () => {} }));

vi.mock("@/app/lib/authEvents", () => ({ authenticatedFetch: vi.fn() }));
vi.mock("@/app/lib/mikeApi", () => ({
    getDocumentFileUrl: (id: string, version?: string | null) => `/api/document/${id}?version=${version ?? ""}`,
    replaceDocumentVersionFile: replaceVersion,
    listDocumentVersions: vi.fn().mockResolvedValue({ current_version_id: "v1", versions: [] }),
    MikeApiError: class extends Error {},
}));
vi.mock("./EigenpalDocxRenderer", () => ({
    default: (props: DocxRendererProps) => <MockRenderer {...props} />,
}));

function MockRenderer({ bytes, mode, readOnly, onChange, onRevisionsResolved, onReady, onError, onRefused, onSave }: DocxRendererProps) {
    const scroll = useRef<HTMLDivElement>(null);
    const content = useRef<HTMLDivElement>(null);
    const revision = new Uint8Array(bytes)[0];
    useEffect(() => { notifyChange.current = () => onChange?.(); }, [onChange]);
    useEffect(() => {
        if (scroll.current && content.current) onReady({ scroll: scroll.current, content: content.current, exportDocx, replayEdit });
    }, [bytes, onReady, onError, onRefused]);
    return (
        <div ref={scroll} data-testid="renderer-scroll" data-mode={mode} data-read-only={readOnly}>
            <button onClick={onChange}>Change document</button>
            <button onClick={() => onRevisionsResolved?.(["4", "3"], "reject")}>Reject change in document</button>
            <button onClick={() => void onSave?.()}>Save document</button>
            <div ref={content}><p>Document revision {revision}</p></div>
        </div>
    );
}

const sha = (...bytes: number[]) => createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
const replayOf = (base: string, result: string): DocEditReplay => ({
    base_sha256: base, result_sha256: result, author: "Reader", text_digest: "digest",
    steps: [{ op: "delete_paragraph", para: 3 }],
});
const offer = (documentId: string, replay: DocEditReplay) =>
    offerDocEdit({ documentId, versionId: "v2", versionNumber: 2, replay, revisionIds: ["7", "8"] });

beforeEach(() => {
    // jsdom ArrayBuffers belong to a different realm than Node's WebCrypto.
    vi.stubGlobal("crypto", { subtle: { digest: (algorithm: string, bytes: ArrayBuffer) =>
        webcrypto.subtle.digest(algorithm, Buffer.from(new Uint8Array(bytes))) } });
    replaceVersion.mockReset().mockResolvedValue({ id: "v2" });
    exportDocx.mockReset().mockResolvedValue(new Uint8Array([42]).buffer);
    replayEdit.mockReset().mockResolvedValue(true);
    vi.mocked(authenticatedFetch).mockReset();
    vi.mocked(authenticatedFetch).mockResolvedValue(new Response(new Uint8Array([1])));
});
afterEach(async () => {
    cleanup();
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

async function editorReady(text: string) {
    await screen.findByText(text);
    const editor = await screen.findByTestId("renderer-scroll");
    await waitFor(() => expect(screen.queryByRole("status", { name: "Loading document" })).toBeNull());
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    return editor;
}

it("replays an assistant edit in the open editor and keeps that editor when its tab moves to the new version", async () => {
    const saveState = vi.fn();
    const view = (versionId: string) => <DocxView documentId="live" versionId={versionId} cacheBytes={false}
        defaultMode="edit" onSaveStateChange={saveState} />;
    const { rerender } = render(view("v1"));
    const editor = await editorReady("Document revision 1");
    const replay = replayOf(sha(1), sha(2));
    const adopted = vi.fn();
    const stop = onDocEditAdopted(adopted);

    await act(async () => { expect(await offer("live", replay)).toBe(true); });
    stop();

    expect(replayEdit).toHaveBeenCalledWith(replay, ["7", "8"]);
    // Whatever owns the tab is told to move it off the version it was opened on.
    expect(adopted).toHaveBeenCalledExactlyOnceWith({
        documentId: "live", fromVersionId: "v1", versionId: "v2", versionNumber: 2,
    });
    // The edit is the server's, already saved: nothing of the reader's is unsaved.
    expect(saveState).toHaveBeenLastCalledWith("live", expect.objectContaining({ dirty: false }));
    expect(replaceVersion).not.toHaveBeenCalled();

    // The tab is pointed at the version the edit made, whose stored file the
    // editor already matches.
    vi.mocked(authenticatedFetch).mockResolvedValue(new Response(new Uint8Array([2])));
    rerender(view("v2"));
    await waitFor(() => expect(vi.mocked(authenticatedFetch).mock.calls.at(-1)?.[0]).toContain("version=v2"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(screen.getByTestId("renderer-scroll")).toBe(editor);
    expect(screen.getByText("Document revision 1")).toBeTruthy();

    // The reader's next change (an undo of the edit, say) saves over that file.
    fireEvent.click(screen.getByRole("button", { name: "Change document" }));
    fireEvent.click(screen.getByRole("button", { name: "Save document" }));
    await waitFor(() => expect(replaceVersion).toHaveBeenCalledOnce());
    expect(replaceVersion.mock.calls[0].slice(0, 2)).toEqual(["live", "v2"]);
    expect(replaceVersion.mock.calls[0][4]).toEqual({ expectedContentSha256: sha(2), generatePdf: false });
});

it("opens the original version afresh when the tab of a replayed editor returns to it", async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (url) =>
        new Response(new Uint8Array([String(url).includes("version=v2") ? 2 : 1])));
    const view = (versionId: string) => <DocxView documentId="back" versionId={versionId} cacheBytes={false} defaultMode="edit" />;
    const { rerender } = render(view("v1"));
    const editor = await editorReady("Document revision 1");
    await act(async () => { expect(await offer("back", replayOf(sha(1), sha(2)))).toBe(true); });
    rerender(view("v2"));
    await waitFor(() => expect(vi.mocked(authenticatedFetch).mock.calls.at(-1)?.[0]).toContain("version=v2"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(screen.getByTestId("renderer-scroll")).toBe(editor);

    // An earlier answer's card, say, points the tab back at the version the
    // editor was opened on. The editor holds the edit that version lacks.
    rerender(view("v1"));
    await waitFor(() => expect(screen.queryByTestId("renderer-scroll")).not.toBe(editor));
    await editorReady("Document revision 1");

    // What the reader changes there is saved to the version the tab shows.
    fireEvent.click(screen.getByRole("button", { name: "Change document" }));
    fireEvent.click(screen.getByRole("button", { name: "Save document" }));
    await waitFor(() => expect(replaceVersion).toHaveBeenCalledOnce());
    expect(replaceVersion.mock.calls[0].slice(0, 2)).toEqual(["back", "v1"]);
    expect(replaceVersion.mock.calls[0][4]).toEqual({ expectedContentSha256: sha(1), generatePdf: false });
});

it("leaves a newly opened view alone when a replay finishes after its tab has moved on", async () => {
    vi.mocked(authenticatedFetch).mockImplementation(async (url) =>
        new Response(new Uint8Array([String(url).includes("version=v3") ? 3 : 1])));
    const view = (versionId: string) => <DocxView documentId="late" versionId={versionId} cacheBytes={false} defaultMode="edit" />;
    const { rerender } = render(view("v1"));
    await editorReady("Document revision 1");
    let finish!: (taken: boolean) => void;
    replayEdit.mockReturnValue(new Promise<boolean>((resolve) => { finish = resolve; }));
    const adopted = vi.fn();
    const stop = onDocEditAdopted(adopted);
    const taken = offer("late", replayOf(sha(1), sha(2)));
    await waitFor(() => expect(replayEdit).toHaveBeenCalled());

    // The reader opens another version while the edit is still being replayed.
    rerender(view("v3"));
    const opened = await editorReady("Document revision 3");
    await act(async () => {
        finish(true);
        expect(await taken).toBe(false);
    });
    stop();

    // The editor that took the edit is gone: nothing follows it anywhere.
    expect(adopted).not.toHaveBeenCalled();
    expect(screen.getByTestId("renderer-scroll")).toBe(opened);
});

it("does not count the replay's own changes as the reader's unsaved edits", async () => {
    const saveState = vi.fn();
    render(<DocxView documentId="quiet" versionId="v1" cacheBytes={false} defaultMode="edit" onSaveStateChange={saveState} />);
    await editorReady("Document revision 1");
    replayEdit.mockImplementation(async () => {
        notifyChange.current();
        notifyChange.current();
        return true;
    });

    await act(async () => { expect(await offer("quiet", replayOf(sha(1), sha(2)))).toBe(true); });
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(saveState.mock.calls.every(([, state]) => !state?.dirty)).toBe(true);
    expect(replaceVersion).not.toHaveBeenCalled();
});

it("declines an edit made against other bytes, leaving the editor and its tab untouched", async () => {
    render(<DocxView documentId="stale" versionId="v1" cacheBytes={false} defaultMode="edit" />);
    await editorReady("Document revision 1");
    const adopted = vi.fn();
    const stop = onDocEditAdopted(adopted);

    await act(async () => { expect(await offer("stale", replayOf(sha(9), sha(2)))).toBe(false); });
    stop();

    expect(replayEdit).not.toHaveBeenCalled();
    expect(adopted).not.toHaveBeenCalled();
});

it("declines while the reader has unsaved changes of their own", async () => {
    render(<DocxView documentId="dirty" versionId="v1" cacheBytes={false} defaultMode="edit" />);
    await editorReady("Document revision 1");
    fireEvent.click(screen.getByRole("button", { name: "Change document" }));

    await act(async () => { expect(await offer("dirty", replayOf(sha(1), sha(2)))).toBe(false); });

    expect(replayEdit).not.toHaveBeenCalled();
});

it("loads the new version the usual way when the editor will not take the edit", async () => {
    const view = (versionId: string) => <DocxView documentId="refused" versionId={versionId} cacheBytes={false} defaultMode="edit" />;
    const { rerender } = render(view("v1"));
    const editor = await editorReady("Document revision 1");
    replayEdit.mockResolvedValue(false);

    await act(async () => { expect(await offer("refused", replayOf(sha(1), sha(2)))).toBe(false); });

    vi.mocked(authenticatedFetch).mockResolvedValue(new Response(new Uint8Array([2])));
    rerender(view("v2"));
    await editorReady("Document revision 2");
    expect(screen.getByTestId("renderer-scroll")).not.toBe(editor);
});

it("opens the same bytes afresh when a failed replay could not be undone", async () => {
    render(<DocxView documentId="broken" versionId="v1" cacheBytes={false} defaultMode="edit" />);
    const editor = await editorReady("Document revision 1");
    replayEdit.mockRejectedValue(new Error("docx replay could not be undone"));

    await act(async () => { expect(await offer("broken", replayOf(sha(1), sha(2)))).toBe(false); });

    await editorReady("Document revision 1");
    expect(screen.getByTestId("renderer-scroll")).not.toBe(editor);
    expect(replaceVersion).not.toHaveBeenCalled();
});

it("still replaces a replayed editor when the stored file changes again", async () => {
    const view = (refetchKey: number) => <DocxView documentId="moved-on" versionId="v1" cacheBytes={false}
        defaultMode="edit" refetchKey={refetchKey} />;
    const { rerender } = render(view(0));
    const editor = await editorReady("Document revision 1");
    await act(async () => { expect(await offer("moved-on", replayOf(sha(1), sha(2)))).toBe(true); });

    // A card's Accept rewrote the file on the server: neither the bytes the
    // editor opened nor the result it replayed.
    vi.mocked(authenticatedFetch).mockResolvedValue(new Response(new Uint8Array([5])));
    rerender(view(1));
    await editorReady("Document revision 5");
    expect(screen.getByTestId("renderer-scroll")).not.toBe(editor);
});

it("offers nothing to a viewer that cannot save", async () => {
    render(<DocxView documentId="read-only" versionId="v1" cacheBytes={false} defaultMode="edit" canEdit={false} />);
    await editorReady("Document revision 1");

    await act(async () => { expect(await offer("read-only", replayOf(sha(1), sha(2)))).toBe(false); });

    expect(replayEdit).not.toHaveBeenCalled();
});

it("tells the chat a change was decided in the document only once the file without it is stored", async () => {
    render(<DocxView documentId="decided" versionId="v1" cacheBytes={false} defaultMode="edit" canEdit />);
    await editorReady("Document revision 1");
    const resolved = vi.fn();
    const stop = onDocRevisionsResolved(resolved);
    let stored!: (value: unknown) => void;
    replaceVersion.mockReturnValue(new Promise((resolve) => { stored = resolve; }));

    fireEvent.click(screen.getByRole("button", { name: "Reject change in document" }));
    // Saved at once, not after the usual pause: the card is waiting on it.
    await waitFor(() => expect(replaceVersion).toHaveBeenCalledOnce());
    // The server would still find the change in the file it holds.
    expect(resolved).not.toHaveBeenCalled();

    await act(async () => { stored({ id: "v1" }); });
    stop();
    expect(resolved).toHaveBeenCalledExactlyOnceWith({ documentId: "decided", ids: ["4", "3"], verb: "reject" });
});

it("tells the chat nothing when that save fails", async () => {
    render(<DocxView documentId="unsaved" versionId="v1" cacheBytes={false} defaultMode="edit" canEdit />);
    await editorReady("Document revision 1");
    const resolved = vi.fn();
    const stop = onDocRevisionsResolved(resolved);
    replaceVersion.mockRejectedValue(new Error("offline"));

    fireEvent.click(screen.getByRole("button", { name: "Reject change in document" }));
    await waitFor(() => expect(replaceVersion).toHaveBeenCalledOnce());
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    stop();

    expect(resolved).not.toHaveBeenCalled();
});

it("marks the renderer read-only only for a reader who may not edit", async () => {
    const { unmount } = render(<DocxView documentId="may-edit" versionId="v1" cacheBytes={false} defaultMode="edit" canEdit toolbarVisible={false} />);
    expect((await editorReady("Document revision 1")).dataset.readOnly).toBe("false");
    unmount();
    // A response body is read once.
    vi.mocked(authenticatedFetch).mockResolvedValue(new Response(new Uint8Array([1])));
    render(<DocxView documentId="may-not" versionId="v1" cacheBytes={false} defaultMode="edit" canEdit={false} />);
    expect((await editorReady("Document revision 1")).dataset.readOnly).toBe("true");
});
