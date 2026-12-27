import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import PptxRenderer from "./EigenpalPptxRenderer";

const state = vi.hoisted(() => ({
    props: {} as Record<string, unknown>,
    status: "loading" as "empty" | "loading" | "ready" | "error",
    failure: null as { reason: string } | null,
    find: vi.fn(),
    clear: vi.fn(),
    setSelection: vi.fn(),
}));
vi.mock("@pptx-editor.dev/core/styles/editor.css", () => ({}));
vi.mock("@pptx-editor.dev/react", () => {
    const editor = { setSelection: state.setSelection };
    const search = { find: state.find, clear: state.clear };
    const PptxEditor = Object.assign(
        (props: Record<string, unknown>) => {
            state.props = props;
            return <div>{props.children as ReactNode}</div>;
        },
        { SlideRail: { Collapse: () => null, Expand: () => null } },
    );
    return {
        PptxEditor,
        useEditorState: <T,>(select: (snapshot: { status: string }) => T) =>
            select({ status: state.status }),
        useOpenFailure: () => ({ failure: state.failure }),
        useDocumentSearch: () => search,
        usePptxEditor: () => editor,
    };
});

const bytes = new ArrayBuffer(4);

function show(quotes?: string[], quoteFocusKey?: number) {
    const onReady = vi.fn();
    const onRefused = vi.fn();
    const view = render(
        <PptxRenderer bytes={bytes} quotes={quotes} quoteFocusKey={quoteFocusKey}
            onReady={onReady} onRefused={onRefused} />,
    );
    const rerender = (next: string[] | undefined = quotes, key = quoteFocusKey) =>
        view.rerender(
            <PptxRenderer bytes={bytes} quotes={next} quoteFocusKey={key}
                onReady={onReady} onRefused={onRefused} />,
        );
    return { onReady, onRefused, rerender };
}

beforeEach(() => {
    vi.clearAllMocks();
    state.status = "loading";
    state.failure = null;
    state.find.mockReturnValue([{ index: 0 }]);
});

describe("EigenpalPptxRenderer", () => {
    it("opens the deck read-only, without editing chrome or the editor's own failure notice", () => {
        show();

        expect(state.props).toMatchObject({
            mode: "view",
            toolbar: false,
            contextMenu: false,
            openFailure: false,
            locale: { notes: { placeholder: "No speaker notes" } },
            slideRail: { preset: false, open: true },
        });
        expect(state.props.document).toEqual(new Uint8Array(bytes));
        // Readiness comes from the deck's status, not the instance callback.
        expect(state.props.onReady).toBeUndefined();
    });

    it("waits for the deck itself to load before reporting ready and finding the citation", () => {
        const { onReady, rerender } = show(["Change of control"]);

        expect(onReady).not.toHaveBeenCalled();
        expect(state.find).not.toHaveBeenCalled();

        state.status = "ready";
        rerender();

        expect(onReady).toHaveBeenCalled();
        expect(state.find).toHaveBeenCalledWith("Change of control", { selectFirst: true });
        expect(state.setSelection).not.toHaveBeenCalled();
    });

    it("clears the earlier passage's selection when the next citation is not in the deck", () => {
        state.status = "ready";
        const { rerender } = show(["Change of control"]);
        expect(state.setSelection).not.toHaveBeenCalled();

        state.find.mockReturnValue([]);
        rerender(["Not in this deck"]);

        expect(state.clear).toHaveBeenCalled();
        expect(state.setSelection).toHaveBeenLastCalledWith({ kind: "none" });

        state.setSelection.mockClear();
        rerender(undefined);
        expect(state.setSelection).toHaveBeenLastCalledWith({ kind: "none" });
    });

    it("finds the citation again when it is focused again", () => {
        state.status = "ready";
        const { rerender } = show(["Change of control"], 1);
        state.find.mockClear();

        rerender(["Change of control"], 2);

        expect(state.find).toHaveBeenCalledWith("Change of control", { selectFirst: true });
    });

    it.each([
        ["a refusal", () => { state.failure = { reason: "unsupported" }; }],
        ["a failed load", () => { state.status = "error"; }],
    ])("reports %s as a refused deck", (_name, fail) => {
        const { onRefused, rerender } = show();
        expect(onRefused).not.toHaveBeenCalled();

        fail();
        rerender();

        expect(onRefused).toHaveBeenCalled();
    });
});
