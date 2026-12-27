import type { DocxEdit, FontChange } from "../../../../lib/docxEditEngine";

/** The argument list an edit came from, and its place in it. */
export type EditOrigin = {
  list: "edits" | "format_text" | "delete_paragraphs" | "insert_paragraphs";
  index: number;
};

const text = (value: unknown): string => (value == null ? "" : String(value));
const reasonOf = (value: unknown): string | undefined =>
  value ? String(value) : undefined;
/**
 * The entries of one list that are objects, each with the position the model
 * wrote it at: an entry skipped here must not renumber the ones after it.
 */
const rows = (
  value: unknown,
): { row: Record<string, unknown>; index: number }[] =>
  Array.isArray(value)
    ? value.flatMap((row, index) =>
        row && typeof row === "object"
          ? [{ row: row as Record<string, unknown>, index }]
          : [],
      )
    : [];

function fontOf(row: Record<string, unknown>): FontChange {
  const font: FontChange = {};
  if (typeof row.font_family === "string" && row.font_family.trim())
    font.family = row.font_family.trim();
  if (typeof row.font_size === "number" && Number.isFinite(row.font_size))
    font.size = row.font_size;
  if (typeof row.bold === "boolean") font.bold = row.bold;
  if (typeof row.italic === "boolean") font.italic = row.italic;
  if (typeof row.underline === "boolean") font.underline = row.underline;
  return font;
}

/**
 * The edit_document arguments as one list of edits. The model writes four
 * lists, one per kind, so each has a plain schema; `origins` maps a combined
 * index back to the list and position the model used, for its error report.
 */
export function parseEditDocumentArgs(args: Record<string, unknown>): {
  edits: DocxEdit[];
  origins: EditOrigin[];
} {
  const edits: DocxEdit[] = [];
  const origins: EditOrigin[] = [];
  rows(args.edits).forEach(({ row, index }) => {
    edits.push({
      find: text(row.find),
      replace: text(row.replace),
      context_before: text(row.context_before),
      context_after: text(row.context_after),
      reason: reasonOf(row.reason),
    });
    origins.push({ list: "edits", index });
  });
  rows(args.format_text).forEach(({ row, index }) => {
    edits.push({
      type: "format",
      find: text(row.find),
      context_before: text(row.context_before),
      context_after: text(row.context_after),
      font: fontOf(row),
      reason: reasonOf(row.reason),
    });
    origins.push({ list: "format_text", index });
  });
  rows(args.delete_paragraphs).forEach(({ row, index }) => {
    edits.push({
      type: "delete_paragraph",
      anchor: text(row.anchor),
      reason: reasonOf(row.reason),
    });
    origins.push({ list: "delete_paragraphs", index });
  });
  rows(args.insert_paragraphs).forEach(({ row, index }) => {
    edits.push({
      type: "insert_paragraph",
      anchor: text(row.anchor),
      position: row.position === "before" ? "before" : "after",
      text: text(row.text),
      ...(typeof row.format_like === "string" && row.format_like.trim()
        ? { format_like: row.format_like }
        : {}),
      reason: reasonOf(row.reason),
    });
    origins.push({ list: "insert_paragraphs", index });
  });
  return { edits, origins };
}
