import { afterEach, describe, expect, it, vi } from "vitest";
import {
    dockHighlightBubble,
    highlightRects,
    placeHighlightBubble,
} from "./highlightBubblePlacement";
import type { EditAnnotation } from "./types";

const box = (left: number, top: number, width: number, height = 20) => ({
    left,
    top,
    right: left + width,
    bottom: top + height,
});
const viewport = box(0, 0, 600, 800);
const size = { width: 200, height: 36 };

describe("placeHighlightBubble", () => {
    it("sits above the first line, starting where it starts", () => {
        const rects = [box(120, 300, 300), box(40, 320, 500)];
        expect(placeHighlightBubble(rects, viewport, size)).toEqual({ left: 120, top: 300 - 6 - 36 });
    });

    it("goes below the last line where there is no room above", () => {
        const rects = [box(120, 10, 300), box(40, 30, 500)];
        expect(placeHighlightBubble(rects, viewport, size)).toEqual({ left: 120, top: 50 + 6 });
    });

    it("stays on the canvas beside a highlight that fills it", () => {
        expect(placeHighlightBubble([box(0, -50, 600, 900)], viewport, size)).toEqual({ left: 8, top: 8 });
    });

    it("is kept inside the canvas at its right edge", () => {
        expect(placeHighlightBubble([box(550, 300, 40)], viewport, size)?.left).toBe(600 - 8 - 200);
    });

    it("follows the part of the highlight that is in view", () => {
        const rects = [box(40, -400, 300), box(40, 500, 300)];
        expect(placeHighlightBubble(rects, viewport, size)?.top).toBe(500 - 6 - 36);
    });

    it("has no place while the highlight is scrolled away, or is not painted", () => {
        expect(placeHighlightBubble([box(40, 900, 300)], viewport, size)).toBeNull();
        expect(placeHighlightBubble([box(40, -30, 300)], viewport, size)).toBeNull();
        expect(placeHighlightBubble([], viewport, size)).toBeNull();
    });

    it("docks over the middle of the bottom of the canvas", () => {
        expect(dockHighlightBubble(viewport, size)).toEqual({ left: 200, top: 800 - 16 - 36 });
    });
});

describe("highlightRects", () => {
    afterEach(() => vi.restoreAllMocks());
    const host = (html: string) => {
        const element = document.createElement("div");
        element.innerHTML = html;
        // jsdom has no layout: place each mark by its own attribute.
        vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
            const y = this.dataset.y;
            const height = Number(this.dataset.height ?? 20);
            return (y === undefined ? [] : [new DOMRect(0, Number(y), 100, height)]) as unknown as DOMRectList;
        });
        return element;
    };
    const tops = (element: HTMLElement, edit: Partial<EditAnnotation> | null = null) =>
        highlightRects(element, edit as EditAnnotation | null).map((rect) => rect.top);

    it.each([
        ["PDF", '<span class="pdf-text-highlight" data-y="40"></span><span class="pdf-text-highlight" data-y="10"></span>', [10, 40]],
        ["legal source", '<mark class="case-quote-highlight" data-y="5"></mark>', [5]],
        ["spreadsheet", '<div data-highlight-anchor data-y="7"></div>', [7]],
        ["DOCX citation", '<div data-highlight-set="citation"><div class="docx-text-highlight" data-y="9"></div></div>', [9]],
        ["Find result, which is not a citation", '<div data-highlight-set="search"><div class="docx-text-highlight" data-y="9"></div></div>', []],
    ])("finds the highlight of a %s", (_, html, expected) => {
        expect(tops(host(html))).toEqual(expected);
    });

    const revisions =
        '<del data-revision-kind="delete" data-revision-id="7" data-y="10"></del>' +
        '<ins data-revision-kind="insert" data-revision-id="8" data-y="30"></ins>' +
        '<ins data-revision-kind="insert" data-revision-id="9" data-y="50"></ins>';

    it("finds both halves of one tracked change, and no other", () => {
        expect(tops(host(revisions), { ins_w_id: "8", del_w_id: "7" })).toEqual([10, 30]);
    });

    it("finds a font change, which is neither inserted nor deleted text", () => {
        const html = `${revisions}<span data-revision-kind="format" data-revision-id="0" data-y="70"></span>`;
        expect(tops(host(html), { op: "format", ins_w_id: "0", w_ids: ["0"] })).toEqual([70]);
    });

    it("finds an added paragraph whose first id is on its mark, which has no height", () => {
        const html =
            '<ins data-revision-kind="insert" data-revision-id="3" data-y="30"></ins>' +
            '<span data-revision-kind="insert" data-revision-id="4" data-y="36" data-height="0"></span>';
        expect(tops(host(html), { op: "insert_paragraph", ins_w_id: "4", w_ids: ["4", "3"] })).toEqual([30]);
    });

    it("places an empty paragraph by its mark alone", () => {
        const html = '<span data-revision-kind="delete" data-revision-id="2" data-y="36" data-height="0"></span>';
        expect(tops(host(html), { op: "delete_paragraph", del_w_id: "2", w_ids: ["2"] })).toEqual([36]);
    });

    it("finds a change painted as text when the review model does not know it", () => {
        const html = `${revisions}<div data-highlight-set="citation"><div class="docx-text-highlight" data-y="80"></div></div>`;
        expect(tops(host(html), { ins_w_id: "404", deleted_text: "" })).toEqual([80]);
    });
});
