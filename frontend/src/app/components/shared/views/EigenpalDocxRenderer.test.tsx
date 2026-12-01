import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { docxModules } from "@/app/lib/docxReviewModule";
import DocxRenderer from "./EigenpalDocxRenderer";

const state = vi.hoisted(() => ({
    props: {} as Record<string, unknown>,
    user: { id: "user-1", email: "reviewer@example.test" } as { id: string; email: string } | null,
    name: "Signed-in reviewer" as string | null,
    failure: null as { code: string; reason: string } | null,
    review: {} as Record<string, unknown>,
}));
vi.mock("@docx-editor.dev/react", () => ({ useOpenFailure: () => ({ failure: state.failure }), DocxEditor: (props: Record<string, unknown>) => { state.props = props; return <div>{props.children as ReactNode}<div className="docx-toolbar" role="toolbar" /><div className="docx-paginated-surface" /><div className="docx-editor__scroll-container" /></div>; } }));
vi.mock("@docx-editor.dev/fonts", () => ({ packagedFonts: () => ({}) }));
vi.mock("./DocxReviewPanel", () => ({ DocxReviewPanel: (props: Record<string, unknown>) => { state.review = props; return null; } }));
vi.mock("@/app/contexts/AuthContext", () => ({ useOptionalAuth: () => ({ user: state.user }) }));
vi.mock("@/app/contexts/UserProfileContext", () => ({ useOptionalUserProfile: () => ({ profile: { displayName: state.name } }) }));

it("registers the open-source review module and updates author without replacing document bytes", () => {
    const props = { bytes: new ArrayBuffer(1), mode: "edit" as const, onReady: vi.fn(), onError: vi.fn(), onRefused: vi.fn(), onChange: vi.fn() };
    const { rerender } = render(<DocxRenderer {...props} />);
    const document = state.props.document;
    expect(state.props.modules).toBe(docxModules);
    expect(state.props.i18n).toEqual({ formattingBar: { commentsAndChanges: "Comments" } });
    expect(state.props.author).toBe("Signed-in reviewer");
    expect(state.props.onChange).toBe(props.onChange);
    state.name = null;
    rerender(<DocxRenderer {...props} />);
    expect(state.props.author).toBe("reviewer@example.test");
    expect(state.props.document).toBe(document);
    state.user = null;
    rerender(<DocxRenderer {...props} />);
    expect(state.props.author).toBeUndefined();
    rerender(<DocxRenderer {...props} author="Standalone reviewer" />);
    expect(state.props.author).toBe("Standalone reviewer");
});


it("locks the native editor when Edit is off without replacing its document", () => {
    const props = { bytes: new ArrayBuffer(1), mode: "edit" as const, onReady: vi.fn(), onError: vi.fn(), onRefused: vi.fn() };
    const { rerender } = render(<DocxRenderer {...props} toolbarVisible={false} />);
    const document = state.props.document;
    expect(state.props.mode).toBe("view");
    rerender(<DocxRenderer {...props} toolbarVisible />);
    expect(state.props.mode).toBe("edit");
    expect(state.props.document).toBe(document);
    rerender(<DocxRenderer {...props} toolbarVisible={false} />);
    expect(state.props.mode).toBe("view");
    expect(state.props.document).toBe(document);
    rerender(<DocxRenderer {...props} mode="view" toolbarVisible />);
    expect(state.props.mode).toBe("view");
});

it("toggles navigation from More and follows the panel close action", async () => {
    const user = userEvent.setup();
    const props = { bytes: new ArrayBuffer(1), mode: "edit" as const, onReady: vi.fn(), onError: vi.fn(), onRefused: vi.fn() };
    const { unmount } = render(<DocxRenderer {...props} />);
    const editor = {
        snapshot: () => ({ reviewPaneOpen: false }),
        on: vi.fn().mockReturnValue(vi.fn()),
    };
    act(() => (state.props.onReady as (editor: unknown) => void)(editor));
    const navigation = () => state.props.navigation as { toggle: boolean; open: boolean; onOpenChange: (open: boolean) => void };
    const more = within(screen.getByRole("toolbar")).getByRole("button", { name: "More" });
    expect(navigation().toggle).toBe(false);
    expect(navigation().open).toBe(false);
    expect(screen.queryByRole("button", { name: "Document navigation" })).toBeNull();
    await user.click(more);
    expect(screen.getByRole("menuitemcheckbox", { name: "Navigation pane" })).toHaveAttribute("aria-checked", "false");
    await user.click(screen.getByRole("menuitemcheckbox", { name: "Navigation pane" }));
    expect(navigation().open).toBe(true);
    await user.click(more);
    expect(screen.getByRole("menuitemcheckbox", { name: "Navigation pane" })).toHaveAttribute("aria-checked", "true");
    await user.click(screen.getByRole("menuitemcheckbox", { name: "Navigation pane" }));
    expect(navigation().open).toBe(false);
    await user.click(more);
    await user.click(screen.getByRole("menuitemcheckbox", { name: "Navigation pane" }));
    act(() => navigation().onOpenChange(false));
    await user.click(more);
    expect(screen.getByRole("menuitemcheckbox", { name: "Navigation pane" })).toHaveAttribute("aria-checked", "false");
    expect(props.onError).not.toHaveBeenCalled();
    unmount();
    expect(screen.queryByRole("menuitemcheckbox", { name: "Navigation pane" })).toBeNull();
});


vi.mock("./docxReplay", () => ({ replayDocEdit: vi.fn() }));

it("activates an inserted paragraph's whole decision when given every id it carries", () => {
    const onReady = vi.fn();
    render(<DocxRenderer bytes={new ArrayBuffer(1)} mode="edit" onReady={onReady} onError={vi.fn()} onRefused={vi.fn()} />);
    const editor = {
        snapshot: () => ({ reviewPaneOpen: false }),
        on: vi.fn().mockReturnValue(vi.fn()),
        // The paragraph's words and its mark are one decision with two ids.
        getReviewItems: () => [{
            kind: "revision", key: "inserted-paragraph", isActive: false,
            item: { addresses: [{ id: "12" }, { id: "11" }], ranges: [{ partName: "/word/document.xml", start: { paragraphId: "p" } }] },
        }],
        setActiveReviewItem: vi.fn().mockReturnValue({ ok: true }),
        clearHighlights: vi.fn(),
    };
    act(() => (state.props.onReady as (editor: unknown) => void)(editor));
    const surface = onReady.mock.calls[0][0];

    expect(surface.activateRevision({ ins: "11", all: ["11", "12"] })).toBe(true);
    expect(editor.setActiveReviewItem).toHaveBeenLastCalledWith("inserted-paragraph", { reveal: "center" });
});

it("lifts a locked viewer's read-only mode only for the length of a replayed edit", async () => {
    const { replayDocEdit } = await import("./docxReplay");
    const onReady = vi.fn();
    render(<DocxRenderer bytes={new ArrayBuffer(1)} mode="edit" toolbarVisible={false} onReady={onReady} onError={vi.fn()} onRefused={vi.fn()} />);
    expect(state.props.mode).toBe("view");
    // The editor follows the mode it is given, as the real one does.
    const editor = {
        snapshot: () => ({ reviewPaneOpen: false, editingMode: state.props.mode === "view" ? "viewing" : "editing" }),
        on: vi.fn().mockReturnValue(vi.fn()),
    };
    act(() => (state.props.onReady as (editor: unknown) => void)(editor));
    const surface = onReady.mock.calls[0][0];
    const replay = { steps: [] } as never;
    let modeDuringReplay: unknown;
    vi.mocked(replayDocEdit).mockImplementation(async () => {
        modeDuringReplay = state.props.mode;
        return true;
    });

    // The unlock is a render: let it commit, as it does between frames in a browser.
    let running!: Promise<boolean>;
    act(() => { running = surface.replayEdit(replay, ["7"]); });
    let taken: boolean | undefined;
    await act(async () => { taken = await running; });

    expect(taken).toBe(true);
    expect(replayDocEdit).toHaveBeenCalledWith(editor, replay, ["7"]);
    expect(modeDuringReplay).toBe("edit");
    expect(state.props.mode).toBe("view");
});

it("lifts a locked viewer's read-only mode for a tracked change its reader decides, and reports the decision", async () => {
    const onRevisionsResolved = vi.fn();
    render(<DocxRenderer bytes={new ArrayBuffer(1)} mode="edit" toolbarVisible={false} onRevisionsResolved={onRevisionsResolved}
        onReady={vi.fn()} onError={vi.fn()} onRefused={vi.fn()} />);
    const editor = {
        snapshot: () => ({ reviewPaneOpen: false, editingMode: state.props.mode === "view" ? "viewing" : "editing" }),
        on: vi.fn().mockReturnValue(vi.fn()),
    };
    act(() => (state.props.onReady as (editor: unknown) => void)(editor));
    expect(state.review.onRevisionsResolved).toBe(onRevisionsResolved);
    const unlock = state.review.unlock as <T>(action: () => T) => Promise<T | null>;

    let running!: Promise<string | null>;
    act(() => { running = unlock(() => String(state.props.mode)); });
    let modeDuring: string | null | undefined;
    await act(async () => { modeDuring = await running; });

    expect(modeDuring).toBe("edit");
    expect(state.props.mode).toBe("view");
});

it("offers no unlock, and takes no replay, where the reader may not edit at all", async () => {
    const { replayDocEdit } = await import("./docxReplay");
    vi.mocked(replayDocEdit).mockClear();
    const onReady = vi.fn();
    // A viewer without permission is given the document's own mode and no toolbar.
    render(<DocxRenderer bytes={new ArrayBuffer(1)} mode="edit" toolbarVisible={false} readOnly
        onReady={onReady} onError={vi.fn()} onRefused={vi.fn()} />);
    act(() => (state.props.onReady as (editor: unknown) => void)({
        snapshot: () => ({ reviewPaneOpen: false, editingMode: "viewing" }),
        on: vi.fn().mockReturnValue(vi.fn()),
    }));

    expect(state.review.unlock).toBeUndefined();
    await expect(onReady.mock.calls[0][0].replayEdit({ steps: [] }, [])).resolves.toBe(false);
    expect(replayDocEdit).not.toHaveBeenCalled();
    expect(state.props.mode).toBe("view");
});

it("never replays into a viewer that was opened read-only", async () => {
    const { replayDocEdit } = await import("./docxReplay");
    vi.mocked(replayDocEdit).mockClear();
    const onReady = vi.fn();
    render(<DocxRenderer bytes={new ArrayBuffer(1)} mode="view" onReady={onReady} onError={vi.fn()} onRefused={vi.fn()} />);
    act(() => (state.props.onReady as (editor: unknown) => void)({
        snapshot: () => ({ reviewPaneOpen: false, editingMode: "viewing" }),
        on: vi.fn().mockReturnValue(vi.fn()),
    }));

    await expect(onReady.mock.calls[0][0].replayEdit({ steps: [] }, [])).resolves.toBe(false);
    expect(replayDocEdit).not.toHaveBeenCalled();
    expect(state.props.mode).toBe("view");
});

it("activates the exact native body revision, including paired replacements, and clears only its own highlight", () => {
    const onReady = vi.fn();
    render(<DocxRenderer bytes={new ArrayBuffer(1)} mode="edit" onReady={onReady} onError={vi.fn()} onRefused={vi.fn()} />);
    const revision = (key: string, ids: string[], partName: string, paragraphId: string) => ({
        kind: "revision", key, isActive: false,
        item: { addresses: ids.map((id) => ({ id })), ranges: [{ partName, start: { paragraphId } }] },
    });
    const editor = {
        snapshot: () => ({ reviewPaneOpen: false }),
        on: vi.fn().mockReturnValue(vi.fn()),
        getReviewItems: () => [
            revision("header", ["8"], "/word/header1.xml", "header-paragraph"),
            revision("other", ["18"], "/word/document.xml", "first-page"),
            revision("replacement", ["7", "8"], "/word/document.xml", "third-page"),
        ],
        setActiveReviewItem: vi.fn().mockReturnValue({ ok: true }),
        clearHighlights: vi.fn(),
        findMatches: vi.fn(),
    };
    act(() => (state.props.onReady as (editor: unknown) => void)(editor));
    const surface = onReady.mock.calls[0][0];
    expect(surface.activateRevision({ ins: "8", del: "7" })).toBe(true);
    expect(editor.setActiveReviewItem).toHaveBeenLastCalledWith("replacement", { reveal: "center" });
    // The edit replaces any citation the viewer was showing.
    expect(editor.clearHighlights).toHaveBeenLastCalledWith("citation");
    expect(surface.activateRevision({ ins: "18" })).toBe(true);
    expect(editor.setActiveReviewItem).toHaveBeenLastCalledWith("other", { reveal: "center" });
    expect(surface.activateRevision({ ins: "missing" })).toBe(false);
    expect(editor.setActiveReviewItem).toHaveBeenCalledTimes(2);
    expect(editor.findMatches).not.toHaveBeenCalled();
    // A user moving to another review item must retain that activation.
    surface.clearRevisionHighlight();
    expect(editor.setActiveReviewItem).toHaveBeenCalledTimes(2);
    surface.activateRevision({ ins: "8", del: "7" });
    vi.spyOn(editor, "getReviewItems").mockReturnValue([
        { ...revision("replacement", ["7", "8"], "/word/document.xml", "third-page"), isActive: true },
    ]);
    surface.clearRevisionHighlight();
    expect(editor.setActiveReviewItem).toHaveBeenLastCalledWith(null);
    editor.setActiveReviewItem.mockReturnValueOnce({ ok: false });
    expect(surface.activateRevision({ ins: "8", del: "7" })).toBe(false);

});

it.each([
    { ids: { ins: "8" }, anchor: 12, head: 20 },
    { ids: { del: "7" }, anchor: 4, head: 12 },
])("selects only the $ids half of a native replacement that pairs it with another edit", ({ ids, anchor, head }) => {
    const onReady = vi.fn();
    render(<DocxRenderer bytes={new ArrayBuffer(1)} mode="edit" onReady={onReady} onError={vi.fn()} onRefused={vi.fn()} />);
    const position = (offset: number) => ({ paragraphId: "p", offset });
    const range = (start: number, end: number) => ({ partName: "/word/document.xml", start: position(start), end: position(end) });
    const editor = {
        snapshot: () => ({ reviewPaneOpen: false }),
        on: vi.fn().mockReturnValue(vi.fn()),
        // An unrelated deletion directly before this insertion, with no space between them.
        getReviewItems: () => [{
            kind: "revision", key: "paired", isActive: false,
            item: {
                revisionKind: "replace", replacedRangeCount: 1,
                addresses: [{ id: "7" }, { id: "8" }], ranges: [range(4, 12), range(12, 20)],
            },
        }],
        setActiveReviewItem: vi.fn().mockReturnValue({ ok: true }),
        clearHighlights: vi.fn(),
        exec: vi.fn().mockReturnValue({ ok: true }),
        query: vi.fn(() => "edit"),
    };
    act(() => (state.props.onReady as (editor: unknown) => void)(editor));
    const surface = onReady.mock.calls[0][0];
    expect(surface.activateRevision(ids)).toBe(true);
    expect(editor.setActiveReviewItem).toHaveBeenLastCalledWith(null);
    expect(editor.exec).toHaveBeenLastCalledWith({ type: "setSelection", range: { anchor: position(anchor), head: position(head) } });
});

it.each([false, true])("selects both separated revision ranges across paragraphs=%s and preserves subsequent user selection", (crossParagraphs) => {
    const onReady = vi.fn();
    render(<DocxRenderer bytes={new ArrayBuffer(1)} mode="edit" onReady={onReady} onError={vi.fn()} onRefused={vi.fn()} />);
    const anchor = { paragraphId: "first", offset: 7 };
    const head = { paragraphId: crossParagraphs ? "last" : "first", offset: 80 };
    const revision = (key: string, id: string, start: typeof anchor, end: typeof anchor) => ({
        kind: "revision", key, isActive: false,
        item: { addresses: [{ id }], ranges: [{ partName: "/word/document.xml", start, end }] },
    });
    let selectedText = "";
    const editor = {
        snapshot: () => ({ reviewPaneOpen: false }),
        on: vi.fn().mockReturnValue(vi.fn()),
        // Native document order, independent of the caller's insertion/deletion ID order.
        getReviewItems: () => [
            revision("deletion", "7", anchor, { ...anchor, offset: 35 }),
            revision("insertion", "8", { ...head, offset: 50 }, head),
        ],
        setActiveReviewItem: vi.fn().mockReturnValue({ ok: true }),
        clearHighlights: vi.fn(),
        exec: vi.fn(() => { selectedText = "deleted text with a gap then inserted text"; return { ok: true }; }),
        query: vi.fn(() => selectedText),
        findMatches: vi.fn(),
    };
    act(() => (state.props.onReady as (editor: unknown) => void)(editor));
    const surface = onReady.mock.calls[0][0];
    expect(surface.activateRevision({ ins: "8", del: "7" })).toBe(true);
    expect(editor.setActiveReviewItem).toHaveBeenCalledWith("deletion", { reveal: "center" });
    expect(editor.setActiveReviewItem).toHaveBeenLastCalledWith(null);
    expect(editor.exec).toHaveBeenLastCalledWith({ type: "setSelection", range: { anchor, head } });
    expect(editor.findMatches).not.toHaveBeenCalled();
    surface.clearRevisionHighlight();
    expect(editor.exec).toHaveBeenLastCalledWith({ type: "setSelection", range: { anchor, head: anchor } });
    surface.activateRevision({ ins: "8", del: "7" });
    selectedText = "A later user selection";
    editor.exec.mockClear();
    surface.clearRevisionHighlight();
    expect(editor.exec).not.toHaveBeenCalled();
    editor.exec.mockReturnValueOnce({ ok: false });
    expect(surface.activateRevision({ ins: "8", del: "7" })).toBe(false);
});

it("paints a citation across table cells without touching the selection, centres it, and clears it on deselect", () => {
    const onReady = vi.fn();
    render(<DocxRenderer bytes={new ArrayBuffer(1)} mode="edit" onReady={onReady} onError={vi.fn()} onRefused={vi.fn()} />);
    const first = { blockId: "first-cell", paragraphIndex: 0, start: 0, length: 2, text: "P1" };
    const last = { blockId: "last-cell", paragraphIndex: 1, start: 2, length: 5, text: "hours" };
    const lastCell = { blockId: "last-cell", paragraphIndex: 1, start: 0, length: 1, text: "4" };
    const editor = {
        snapshot: () => ({ reviewPaneOpen: false }),
        on: vi.fn().mockReturnValue(vi.fn()),
        findMatches: (text: string) => ({ P1: [first], hours: [last], "4": [lastCell] })[text] ?? [],
        query: () => [{ text: "P1" }, { text: "4 hours" }],
        setHighlights: vi.fn().mockReturnValue({ applied: 2, unavailable: 0 }),
        clearHighlights: vi.fn(),
        scrollToBlock: vi.fn(),
        selectMatch: vi.fn(),
        exec: vi.fn(),
    };
    act(() => (state.props.onReady as (editor: unknown) => void)(editor));
    const surface = onReady.mock.calls[0][0];
    // Citation whitespace may differ from the document's paragraph breaks.
    expect(surface.selectText("P1 4 hours")).toBe(true);
    expect(editor.setHighlights).toHaveBeenCalledWith("citation", [
        { blockId: "first-cell", start: 0, length: 2, scope: undefined },
        { blockId: "last-cell", start: 0, length: 7, scope: undefined },
    ], { color: "var(--pdf-highlight-background)" });
    expect(editor.scrollToBlock).toHaveBeenCalledWith("first-cell", { block: "center" });
    // A citation is painted, never selected: the reader's caret stays put.
    expect(editor.selectMatch).not.toHaveBeenCalled();
    expect(editor.exec).not.toHaveBeenCalled();
    surface.clearTextSelection();
    expect(editor.clearHighlights).toHaveBeenLastCalledWith("citation");

    // Ranges that no longer paint report failure and leave nothing behind.
    editor.clearHighlights.mockClear();
    editor.setHighlights.mockReturnValueOnce({ applied: 0, unavailable: 2 });
    expect(surface.selectText("P1 4 hours")).toBe(false);
    expect(editor.clearHighlights).toHaveBeenCalledWith("citation");
    expect(surface.selectText("not in the document")).toBe(false);
});

it("keeps font failures non-fatal and permits dismissing their warning", () => {
    const props = { bytes: new ArrayBuffer(1), mode: "edit" as const, onReady: vi.fn(), onError: vi.fn(), onRefused: vi.fn() };
    render(<DocxRenderer {...props} />);
    const document = state.props.document;
    act(() => (state.props.onFontError as (error: Error) => void)(new Error("private font URL")));
    expect(screen.getByRole("status")).toHaveTextContent("Some document fonts could not be loaded");
    expect(screen.queryByText("private font URL")).toBeNull();
    expect(props.onError).not.toHaveBeenCalled();
    expect(state.props.document).toBe(document);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(state.props.document).toBe(document);
    act(() => (state.props.onReady as (editor: unknown) => void)({
        snapshot: () => ({ parseError: new Error("invalid file"), reviewPaneOpen: false }),
        on: vi.fn().mockReturnValue(vi.fn()),
    }));
    expect(props.onError).toHaveBeenCalledOnce();
    expect(props.onReady).not.toHaveBeenCalled();
});

it("turns off the packaged open-failure dialog and reports a refusal, even after the editor is ready", () => {
    const props = { bytes: new ArrayBuffer(1), mode: "view" as const, onReady: vi.fn(), onError: vi.fn(), onRefused: vi.fn() };
    const { rerender } = render(<DocxRenderer {...props} />);
    expect(state.props.openFailure).toBe(false);
    expect(props.onRefused).not.toHaveBeenCalled();
    state.failure = { code: "open.zip-invalid-entry-name", reason: "damaged" };
    try {
        rerender(<DocxRenderer {...props} />);
        expect(props.onRefused).toHaveBeenCalledOnce();
    } finally {
        state.failure = null;
    }
});
