import { expect, it } from "vitest";
import { docxEditElements, docxRevisionElements } from "./docxRevisionElements";

it("matches EigenPal revision IDs across runs without selecting another revision", () => {
    const root = document.createElement("div");
    root.innerHTML = `
        <span data-revision-kind="insert" data-revision-id="8">first</span>
        <span data-revision-kind="insert" data-revision-id="8">second</span>
        <span data-revision-kind="insert" data-revision-id="18">unrelated</span>
        <span data-revision-kind="delete" data-revision-id="7">old</span>`;
    expect(docxRevisionElements(root, "ins", "8").map((element) => element.textContent)).toEqual(["first", "second"]);
    expect(docxRevisionElements(root, "ins", "7")).toEqual([]);
    expect(docxRevisionElements(root, "del", "7").map((element) => element.textContent)).toEqual(["old"]);
});


it("does not substitute a visible revision with identical text for an unpainted ID", () => {
    const root = document.createElement("div");
    root.innerHTML = '<span data-revision-kind="insert" data-revision-id="18">sixty</span>';
    expect(docxRevisionElements(root, "ins", "8", "sixty")).toEqual([]);
    expect(docxRevisionElements(root, "ins", undefined, "sixty")).toHaveLength(1);
});

// The shapes EigenPal 2.37 paints: a font change marks the paragraph, its line
// and each word; an added or removed paragraph's first id is on its mark.
const painted = (html: string) => {
    const root = document.createElement("div");
    root.innerHTML = html;
    return root;
};
const texts = (elements: HTMLElement[]) => elements.map((element) => element.textContent);

it("finds a font change by the words it restyles, not the paragraph around them", () => {
    const root = painted(`
        <div data-revision-kind="format" data-revision-id="0"><div data-revision-kind="format" data-revision-id="0">
            <span data-revision-kind="format" data-revision-id="0">SHORT </span><span data-revision-kind="format" data-revision-id="0">TITLE</span>
        </div></div>
        <span data-revision-kind="insert" data-revision-id="10">unrelated</span>`);
    expect(texts(docxEditElements(root, { ins_w_id: "0", w_ids: ["0"] }))).toEqual(["SHORT ", "TITLE"]);
});

it("finds an added or removed paragraph by every id it carries, words and mark", () => {
    const root = painted(`
        <span data-revision-kind="delete" data-revision-id="1">Removed clause</span><span data-revision-kind="delete" data-revision-id="2" data-revision-ids="2">\u00b6</span>
        <span data-revision-kind="insert" data-revision-id="3">Added clause</span><span data-revision-kind="insert" data-revision-id="4" data-revision-ids="4">\u00b6</span>`);
    expect(texts(docxEditElements(root, { ins_w_id: "4", w_ids: ["4", "3"] }))).toEqual(["Added clause", "\u00b6"]);
    expect(texts(docxEditElements(root, { del_w_id: "2", w_ids: ["2", "1"] }))).toEqual(["Removed clause", "\u00b6"]);
});

it("finds a paragraph mark by a later revision made to it", () => {
    const root = painted('<span data-revision-kind="insert" data-revision-id="4" data-revision-ids="4 9">\u00b6</span>');
    expect(docxEditElements(root, { del_w_id: "9" })).toHaveLength(1);
});

it("finds an edit that has no ids by its words, and leaves one whose ids are unpainted to the viewer", () => {
    const root = painted('<span data-revision-kind="insert" data-revision-id="18">sixty</span>');
    expect(texts(docxEditElements(root, { inserted_text: "sixty", deleted_text: "" }))).toEqual(["sixty"]);
    expect(docxEditElements(root, { ins_w_id: "8", inserted_text: "sixty" })).toEqual([]);
});
