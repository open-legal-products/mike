import { describe, expect, it } from "vitest";
import { parseEditDocumentArgs } from "./editDocumentArgs";

describe("parseEditDocumentArgs", () => {
  it("reads the four lists into one, remembering where each edit came from", () => {
    const { edits, origins } = parseEditDocumentArgs({
      doc_id: "doc-0",
      edits: [{ find: "ten", replace: "twelve", context_before: "is ", context_after: " days", reason: "Term" }],
      insert_paragraphs: [
        { anchor: "Governing law", position: "before", text: "Confidentiality applies." },
        { anchor: "Governing law", text: "Notices are in writing.", format_like: "The Buyer shall pay" },
      ],
      delete_paragraphs: [{ anchor: "The Buyer shall pay", reason: "Superseded" }],
      format_text: [{
        find: "Title", context_before: "", context_after: "",
        font_family: " Times New Roman ", font_size: 14, bold: true, italic: false,
      }],
    });

    expect(edits).toEqual([
      { find: "ten", replace: "twelve", context_before: "is ", context_after: " days", reason: "Term" },
      {
        type: "format", find: "Title", context_before: "", context_after: "", reason: undefined,
        font: { family: "Times New Roman", size: 14, bold: true, italic: false },
      },
      { type: "delete_paragraph", anchor: "The Buyer shall pay", reason: "Superseded" },
      { type: "insert_paragraph", anchor: "Governing law", position: "before", text: "Confidentiality applies.", reason: undefined },
      // A missing position places the paragraph after its anchor.
      {
        type: "insert_paragraph", anchor: "Governing law", position: "after", text: "Notices are in writing.",
        format_like: "The Buyer shall pay", reason: undefined,
      },
    ]);
    expect(origins).toEqual([
      { list: "edits", index: 0 },
      { list: "format_text", index: 0 },
      { list: "delete_paragraphs", index: 0 },
      { list: "insert_paragraphs", index: 0 },
      { list: "insert_paragraphs", index: 1 },
    ]);
  });

  it("answers nothing for arguments that are not lists of objects", () => {
    expect(parseEditDocumentArgs({ doc_id: "doc-0" })).toEqual({ edits: [], origins: [] });
    expect(
      parseEditDocumentArgs({ edits: "replace everything", insert_paragraphs: [null, "text"], format_text: {} }),
    ).toEqual({ edits: [], origins: [] });
  });

  it("keeps the position the model wrote an entry at when an earlier one is not an object", () => {
    const { edits, origins } = parseEditDocumentArgs({
      delete_paragraphs: [null, { anchor: "missing" }],
      insert_paragraphs: ["text", 7, { anchor: "Governing law", position: "after", text: "Notices." }],
    });

    expect(edits.map((edit) => edit.type)).toEqual(["delete_paragraph", "insert_paragraph"]);
    expect(origins).toEqual([
      { list: "delete_paragraphs", index: 1 },
      { list: "insert_paragraphs", index: 2 },
    ]);
  });

  it("ignores font values of the wrong type instead of guessing", () => {
    const { edits } = parseEditDocumentArgs({
      format_text: [{ find: "x", font_size: "14", bold: "yes", font_family: "", underline: true }],
    });
    expect(edits[0]).toMatchObject({ type: "format", font: { underline: true } });
    expect(Object.keys((edits[0] as { font: object }).font)).toEqual(["underline"]);
  });
});
