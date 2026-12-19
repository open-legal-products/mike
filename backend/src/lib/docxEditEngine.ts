/**
 * DOCX edits through the editor's own engine.
 *
 * `applyDocxEdits` records text substitutions, whole-paragraph insertions and
 * deletions, and font changes as ordinary Word revisions. It runs them through
 * `@docx-editor.dev/core`'s headless automation host — the same engine, at the
 * same pinned version, the web editor runs — for two reasons:
 *
 *   - The engine owns the structural rules: an inserted paragraph joins the
 *     list of the paragraph it is placed beside, so automatic numbering
 *     follows; a deleted paragraph is a tracked paragraph-mark deletion.
 *   - Every write is logged as a `ReplayStep`. An editor that has the same
 *     bytes open can run the same steps against its live session, which makes
 *     the assistant's edit one more entry in the reader's undo history instead
 *     of a file swap that resets it.
 *
 * What the model reads is unchanged: edits are still located in the accepted
 * view `readDocxParagraphTexts` returns, with `createEditLocator`. Only the
 * coordinates are translated, from that view to the engine's model offsets.
 *
 * A package the engine will not open (or whose paragraphs do not line up with
 * the accepted view) falls back to the XML rewriter in `docxTrackedChanges`,
 * which only knows substitutions.
 */

import { createHash } from "node:crypto";
import type {
    DocEditReplayStep,
    EditFont,
    EditOperation,
    EditParagraphFormat,
} from "@mike/contracts";
import type {
    AutomationBatchResponse,
    AutomationFontWrite,
    AutomationHandle,
    AutomationHost,
    AutomationOperation,
    AutomationSpan,
} from "@docx-editor.dev/core/automation" with { "resolution-mode": "import" };
import {
    applyTrackedEdits,
    collapseDiff,
    createEditLocator,
    createParagraphLocator,
    readDocxParagraphTexts,
    resolveTrackedChange,
    type AppliedChange,
    type EditError,
    type EditInput,
} from "./docxTrackedChanges";
import { logError } from "./log";
import { safeError } from "./safeError";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

// What reaches a client is declared once, in `@mike/contracts`; the engine's
// names for those shapes are aliases, so the two cannot drift apart.

/** Character formatting an edit may author. Only the fields present are written. */
export type FontChange = EditFont;

export type DocxEditKind = EditOperation;

export type DocxEdit =
    | (EditInput & { type?: "replace" })
    | {
          type: "insert_paragraph";
          /** Text of the existing paragraph the new one is placed beside. */
          anchor: string;
          position: "before" | "after";
          text: string;
          /**
           * Text of an existing paragraph the new one should look like, when
           * that is not the anchor: a clause's body placed under a heading.
           */
          format_like?: string;
          reason?: string;
      }
    | { type: "delete_paragraph"; anchor: string; reason?: string }
    | {
          type: "format";
          find: string;
          context_before: string;
          context_after: string;
          font: FontChange;
          reason?: string;
      };

export interface DocxAppliedChange extends AppliedChange {
    /** Index of the edit this change came from. */
    index: number;
    op: DocxEditKind;
    /** Every `w:id` the change's revisions carry, marks and formatting included. */
    wIds: string[];
    /** The words a `format` change restyles. */
    targetText?: string;
    font?: FontChange;
}

/** Paragraph-level formatting copied from one paragraph onto a new one. */
export type ParagraphLook = EditParagraphFormat;

/**
 * One write, addressed by paragraph position rather than by handle so another
 * host over the same bytes can run it. Positions are the body's paragraphs in
 * reading order at the moment the step runs; offsets are engine model offsets.
 */
export type ReplayStep = DocEditReplayStep;

export interface DocxEditReplay {
    author: string;
    steps: ReplayStep[];
    /** SHA-256 of the body's all-markup text after the last step. */
    textDigest: string;
}

export interface ApplyDocxEditsResult {
    bytes: Buffer;
    changes: DocxAppliedChange[];
    errors: EditError[];
    /** Null when the fallback rewriter applied the edits. */
    replay: DocxEditReplay | null;
}

// ---------------------------------------------------------------------------
// Engine loading
// ---------------------------------------------------------------------------

type CoreAutomation = typeof import("@docx-editor.dev/core/automation", {
    with: { "resolution-mode": "import" },
});
type CoreStore = typeof import("@docx-editor.dev/core/store", {
    with: { "resolution-mode": "import" },
});

let corePromise: Promise<{ automation: CoreAutomation; store: CoreStore }> | null = null;

/** The engine is an ES module; this file compiles to CommonJS. */
function loadCore() {
    corePromise ??= Promise.all([
        import("@docx-editor.dev/core/automation"),
        import("@docx-editor.dev/core/store"),
    ]).then(([automation, store]) => ({ automation, store }));
    // A failed load must not be remembered: the next call tries again.
    corePromise.catch(() => {
        corePromise = null;
    });
    return corePromise;
}

// ---------------------------------------------------------------------------
// Host session
// ---------------------------------------------------------------------------

type Revision = {
    handle: AutomationHandle;
    kind: string;
    author: string;
    span: AutomationSpan;
};

class Refused extends Error {
    constructor(
        readonly code: string,
        readonly detail: string,
    ) {
        super(code);
    }
}

class Session {
    private paragraphList: AutomationHandle[] | null = null;
    private tracking = false;
    readonly steps: ReplayStep[] = [];

    constructor(
        readonly host: AutomationHost,
        readonly body: AutomationHandle,
        readonly author: string,
    ) {}

    static open(host: AutomationHost, author: string): Session {
        const doc = Session.value(host.execute({ operations: [{ op: "getDocument" }] }));
        if (doc?.kind !== "handle") throw new Error("docx host answered no document");
        const body = Session.value(
            host.execute({ operations: [{ op: "getBody", document: doc.handle }] }),
        );
        if (body?.kind !== "handle") throw new Error("docx host answered no body");
        return new Session(host, body.handle, author);
    }

    private static value(response: AutomationBatchResponse, index = 0) {
        const result = response.results[index];
        return result?.status === "ok" ? result.value : null;
    }

    /** Run one batch; a refusal is thrown as its code, never returned half-applied. */
    run(operations: AutomationOperation[]): AutomationBatchResponse {
        const response = this.host.execute({ operations });
        if (!response.ok) {
            const failed = response.results.find((result) => result.status === "error");
            const error = failed?.status === "error" ? failed.error : null;
            throw new Refused(
                error?.code ?? "transaction-refused",
                String((error as { detail?: unknown } | null)?.detail ?? ""),
            );
        }
        return response;
    }

    paragraphs(): AutomationHandle[] {
        if (!this.paragraphList) {
            const value = Session.value(this.run([{ op: "getParagraphs", body: this.body }]));
            this.paragraphList = value?.kind === "handles" ? [...value.handles] : [];
        }
        return this.paragraphList;
    }

    /** Structure changed: positions must be read again. */
    invalidateParagraphs(): void {
        this.paragraphList = null;
    }

    position(paragraph: AutomationHandle): number {
        return this.paragraphs().findIndex((handle) => handle.ref === paragraph.ref);
    }

    modelText(paragraph: AutomationHandle): string {
        const value = Session.value(
            this.run([{ op: "getText", target: paragraph, projection: "model" }]),
        );
        return value?.kind === "text" ? value.text : "";
    }

    revisions(scope: { paragraph: AutomationHandle } | { body: AutomationHandle }): Revision[] {
        const listed = Session.value(
            this.run([
                "body" in scope
                    ? { op: "getRevisions", body: scope.body }
                    : { op: "getRevisions", scope },
            ]),
        );
        const handles = listed?.kind === "handles" ? listed.handles : [];
        if (!handles.length) return [];
        const details = this.run(
            handles.flatMap((revision): AutomationOperation[] => [
                { op: "getRevisionType", revision },
                { op: "getRevisionAuthor", revision },
                { op: "getRevisionRange", revision },
            ]),
        );
        const out: Revision[] = [];
        handles.forEach((handle, index) => {
            const kind = Session.value(details, index * 3);
            const author = Session.value(details, index * 3 + 1);
            const range = Session.value(details, index * 3 + 2);
            if (kind?.kind !== "text" || range?.kind !== "span") return;
            out.push({
                handle,
                kind: kind.text,
                author: author?.kind === "text" ? author.text : "",
                span: range.span,
            });
        });
        return out;
    }

    /**
     * The model ranges of a paragraph that are link text. One query a
     * character, because the engine answers a span's link only when a single
     * link covers all of it.
     */
    linkRanges(paragraph: AutomationHandle, length: number): [number, number][] {
        if (!length) return [];
        const response = this.host.execute({
            operations: Array.from({ length }, (_, offset): AutomationOperation => ({
                op: "getHyperlink",
                span: { start: { paragraph, offset }, end: { paragraph, offset: offset + 1 } },
            })),
        });
        const ranges: [number, number][] = [];
        response.results.forEach((result, offset) => {
            const value = result.status === "ok" ? result.value : null;
            if (value?.kind !== "text" || !value.text) return;
            const last = ranges[ranges.length - 1];
            if (last && last[1] === offset) last[1] = offset + 1;
            else ranges.push([offset, offset + 1]);
        });
        return ranges;
    }

    /** A batch that may be refused, answered as null instead of thrown. */
    private attempt(operations: AutomationOperation[]): AutomationBatchResponse | null {
        const response = this.host.execute({ operations });
        return response.ok ? response : null;
    }

    /** What a paragraph looks like, as far as a new one can be made to match. */
    look(paragraph: AutomationHandle) {
        const read = this.run([
            { op: "getParagraphFormat", paragraph: { paragraph } },
            { op: "getFont", span: { paragraph } },
        ]);
        const format = Session.value(read, 0);
        const font = Session.value(read, 1);
        // A paragraph in no list refuses these; that is the answer.
        const list = Session.value(this.attempt([{ op: "getParagraphList", paragraph }]) ?? { results: [] } as never);
        const listId = list?.kind === "handle"
            ? Session.value(this.attempt([{ op: "getListId", list: list.handle }]) ?? { results: [] } as never)
            : null;
        const level = Session.value(this.attempt([{ op: "getListLevel", paragraph }]) ?? { results: [] } as never);
        return {
            format: format?.kind === "paragraphFormat" ? format.format : null,
            font: font?.kind === "font" ? font.font : null,
            listId: listId?.kind === "number" ? listId.value : null,
            level: level?.kind === "number" ? level.value : 0,
        };
    }

    /** Paragraph and font writes are only revisions while tracking is on. */
    track(): void {
        if (this.tracking) return;
        this.run([{ op: "setChangeTrackingMode", mode: "TrackMineOnly", author: this.author }]);
        this.tracking = true;
    }

    untrack(): void {
        if (!this.tracking) return;
        this.run([{ op: "setChangeTrackingMode", mode: "Off" }]);
        this.tracking = false;
    }

    bodyText(): string {
        const value = Session.value(
            this.run([{ op: "getText", target: this.body, projection: "allMarkup" }]),
        );
        return value?.kind === "text" ? value.text : "";
    }
}

// ---------------------------------------------------------------------------
// Accepted view <-> model offsets
// ---------------------------------------------------------------------------

/** How many characters must agree before two diverged texts count as back in step. */
const RESYNC_LENGTH = 8;
/** How far apart the two texts may drift before the rest is left unmapped. */
const RESYNC_WINDOW = 600;

/**
 * For each character of a paragraph's accepted-view text, the model offset of
 * the same character, or -1 where the model has none.
 *
 * The two texts are the same words read two ways. The model also counts what
 * the accepted view leaves out (pending deletions and link text — passed as
 * `hidden` — tabs, line breaks, and one placeholder per field or picture), and
 * the accepted view spells out a field's cached result where the model holds
 * the placeholder. So this walks both, and on a mismatch skips the shortest
 * stretch of either that brings them back in step.
 *
 * Whole stretches of words the view omits have to be named in `hidden`: left
 * to the walk, a link reading "Fee: $100." followed by the same words as
 * ordinary text would have those words matched to the link.
 */
export function alignViewToModel(
    view: string,
    model: string,
    hidden: readonly (readonly [number, number])[],
): Int32Array {
    const visible: number[] = [];
    for (let offset = 0; offset < model.length; offset++) {
        if (!hidden.some(([start, end]) => offset >= start && offset < end)) visible.push(offset);
    }
    const map = new Int32Array(view.length).fill(-1);
    const inStep = (i: number, j: number): boolean => {
        const length = Math.min(RESYNC_LENGTH, view.length - i, visible.length - j);
        if (length <= 0) return i >= view.length;
        for (let k = 0; k < length; k++) {
            if (view[i + k] !== model[visible[j + k]]) return false;
        }
        return true;
    };
    let i = 0;
    let j = 0;
    while (i < view.length && j < visible.length) {
        if (view[i] === model[visible[j]]) {
            map[i++] = visible[j++];
            continue;
        }
        // The shortest combined skip wins: one placeholder for a field's
        // whole result skips one model character and several of the view's.
        let skipView = 0;
        let skipModel = 0;
        search: for (let distance = 1; distance <= RESYNC_WINDOW; distance++) {
            for (let model = Math.min(distance, visible.length - j); model >= 0; model--) {
                const ahead = distance - model;
                if (i + ahead > view.length) break;
                if (inStep(i + ahead, j + model)) {
                    skipView = ahead;
                    skipModel = model;
                    break search;
                }
            }
        }
        if (!skipView && !skipModel) break;
        i += skipView;
        j += skipModel;
    }
    return map;
}

/** The model range and inserted text that realise an accepted-view change. */
function modelTarget(
    view: string,
    modelLength: number,
    map: Int32Array,
    start: number,
    end: number,
    inserted: string,
): { start: number; end: number; text: string; viewStart: number; viewEnd: number } | null {
    // Model offset just after the last mapped character before `index`.
    const after = (index: number): number | null => {
        for (let k = index - 1; k >= 0; k--) if (map[k] >= 0) return map[k] + 1;
        return null;
    };
    // Model offset of the first mapped character at or after `index`.
    const at = (index: number): number | null => {
        for (let k = index; k < view.length; k++) if (map[k] >= 0) return map[k];
        return null;
    };

    if (start === end) {
        // A pure insertion sits against the text before it, so words stay
        // adjacent when a tab or other unseen content follows.
        if (start > 0 && map[start - 1] < 0) return null;
        const offset = start > 0 ? map[start - 1] + 1 : (at(0) ?? 0);
        return { start: offset, end: offset, text: inserted, viewStart: start, viewEnd: end };
    }

    // A change that begins or ends inside text the model holds as one
    // placeholder (a field's result) widens to the whole of it, and writes
    // the part it was not changing back as text.
    let viewStart = start;
    while (viewStart > 0 && map[viewStart] < 0 && map[viewStart - 1] < 0) viewStart--;
    let viewEnd = end;
    while (viewEnd < view.length && map[viewEnd - 1] < 0 && map[viewEnd] < 0) viewEnd++;

    const modelStart = map[viewStart] >= 0 ? map[viewStart] : (after(viewStart) ?? 0);
    const last = viewEnd - 1;
    const modelEnd = map[last] >= 0 ? map[last] + 1 : (at(viewEnd) ?? modelLength);
    if (modelEnd <= modelStart) return null;
    return {
        start: modelStart,
        end: modelEnd,
        text: view.slice(viewStart, start) + inserted + view.slice(end, viewEnd),
        viewStart,
        viewEnd,
    };
}

/**
 * Text the engine will write: a line feed becomes the in-paragraph line break
 * (a paragraph mark is never smuggled in through text), and control
 * characters XML cannot carry are dropped.
 */
function inlineText(text: string): string {
    return text
        .replace(/\r\n?|\n/g, "\u000B")
        .replace(/[\u0000-\u0008\u000C\u000E-\u001F￾￿]/g, "");
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

type Planned =
    | {
          index: number;
          op: "replace";
          para: number;
          start: number;
          end: number;
          inserted: string;
          edit: EditInput;
      }
    | {
          index: number;
          op: "format";
          para: number;
          start: number;
          end: number;
          font: FontChange;
          edit: Extract<DocxEdit, { type: "format" }>;
      }
    | {
          index: number;
          op: "insert_paragraph";
          para: number;
          /** The paragraph whose look the new one takes, when not the anchor's. */
          like: number | null;
          edit: Extract<DocxEdit, { type: "insert_paragraph" }>;
      }
    | {
          index: number;
          op: "delete_paragraph";
          para: number;
          edit: Extract<DocxEdit, { type: "delete_paragraph" }>;
      };

function fontOf(font: FontChange | undefined): FontChange | null {
    const out: FontChange = {};
    const family = font?.family?.trim();
    if (family) out.family = family;
    if (typeof font?.size === "number" && font.size >= 1 && font.size <= 1638) out.size = font.size;
    if (typeof font?.bold === "boolean") out.bold = font.bold;
    if (typeof font?.italic === "boolean") out.italic = font.italic;
    if (typeof font?.underline === "boolean") out.underline = font.underline;
    return Object.keys(out).length ? out : null;
}

function fontWrite(font: FontChange): AutomationFontWrite {
    return {
        ...(font.family ? { name: font.family } : {}),
        ...(font.size !== undefined ? { size: font.size } : {}),
        ...(font.bold !== undefined ? { bold: font.bold } : {}),
        ...(font.italic !== undefined ? { italic: font.italic } : {}),
        ...(font.underline !== undefined ? { underline: font.underline ? "Single" : "None" } : {}),
    };
}

function plan(
    views: readonly string[],
    edits: readonly DocxEdit[],
): { planned: Planned[]; errors: EditError[] } {
    const locate = createEditLocator(views);
    const locateParagraph = createParagraphLocator(views);
    const planned: Planned[] = [];
    const errors: EditError[] = [];
    const fail = (index: number, reason: string) => errors.push({ index, reason });
    const paragraphOf = (index: number, anchor: string): number | null => {
        if (!anchor.trim()) {
            fail(index, "anchor is required: quote text from the paragraph.");
            return null;
        }
        const located = locateParagraph(anchor);
        if (typeof located !== "number") {
            fail(
                index,
                located === "ambiguous"
                    ? `More than one paragraph contains anchor="${anchor.slice(0, 80)}". Quote more of the paragraph so it is unique.`
                    : `Could not find a paragraph containing anchor="${anchor.slice(0, 80)}". Re-read the document and copy the paragraph's text verbatim.`,
            );
            return null;
        }
        return located;
    };

    edits.forEach((edit, index) => {
        if (edit.type === "insert_paragraph") {
            if (!edit.text.trim()) return fail(index, "text is required for a new paragraph.");
            const para = paragraphOf(index, edit.anchor);
            if (para === null) return;
            let like: number | null = null;
            if (edit.format_like?.trim()) {
                const located = locateParagraph(edit.format_like);
                if (typeof located !== "number") {
                    return fail(
                        index,
                        located === "ambiguous"
                            ? `More than one paragraph contains format_like="${edit.format_like.slice(0, 80)}". Quote more of the paragraph so it is unique.`
                            : `Could not find a paragraph containing format_like="${edit.format_like.slice(0, 80)}". Copy the paragraph's text verbatim, or leave format_like out to copy the anchor's formatting.`,
                    );
                }
                if (located !== para) like = located;
            }
            planned.push({ index, op: "insert_paragraph", para, like, edit });
            return;
        }
        if (edit.type === "delete_paragraph") {
            const para = paragraphOf(index, edit.anchor);
            if (para !== null) planned.push({ index, op: "delete_paragraph", para, edit });
            return;
        }
        if (edit.type === "format") {
            const font = fontOf(edit.font);
            if (!font) return fail(index, "Give at least one of font_family, font_size, bold, italic, underline.");
            if (!edit.find) return fail(index, "find is required: quote the text to format.");
            const located = locate(edit.find, edit.context_before ?? "", edit.context_after ?? "");
            if ("error" in located) return fail(index, located.error);
            planned.push({
                index, op: "format", para: located.paraIdx,
                start: located.start, end: located.end, font, edit,
            });
            return;
        }
        const find = edit.find ?? "";
        const replace = edit.replace ?? "";
        if (!find && !replace) return fail(index, "Empty edit.");
        if (!find && !edit.context_before && !edit.context_after) {
            return fail(index, "Pure insertion requires context_before or context_after.");
        }
        const located = locate(find, edit.context_before ?? "", edit.context_after ?? "");
        if ("error" in located) return fail(index, located.error);
        // Trim to the characters that change, keeping the document's own
        // whitespace and quote style for everything else.
        const original = views[located.paraIdx].slice(located.start, located.end);
        const { deleted, inserted, leadingEq } = collapseDiff(original, replace);
        if (!deleted && !inserted) return fail(index, "The replacement is the same as the existing text.");
        const start = located.start + leadingEq;
        planned.push({
            index, op: "replace", para: located.paraIdx,
            start, end: start + deleted.length, inserted, edit,
        });
    });

    // One paragraph cannot take two claims that the engine would have to
    // merge: a second revision touching the first is recorded as one decision,
    // and the cards could then not be accepted separately.
    const kept: Planned[] = [];
    const deleted = new Set(
        planned.filter((item) => item.op === "delete_paragraph").map((item) => item.para),
    );
    const seenDeletes = new Set<number>();
    for (const item of planned) {
        if (item.op === "delete_paragraph") {
            if (seenDeletes.has(item.para)) {
                fail(item.index, "Another edit already deletes this paragraph.");
                continue;
            }
            seenDeletes.add(item.para);
            kept.push(item);
            continue;
        }
        if (item.op === "insert_paragraph") {
            kept.push(item);
            continue;
        }
        if (deleted.has(item.para)) {
            fail(item.index, "Another edit deletes this paragraph.");
            continue;
        }
        const clash = kept.some(
            (other) =>
                (other.op === "replace" || other.op === "format") &&
                other.para === item.para &&
                item.start <= other.end &&
                other.start <= item.end,
        );
        if (clash) {
            fail(
                item.index,
                "Overlaps or touches a previous edit in the same paragraph. Combine them into one edit, or apply this one in a later call.",
            );
            continue;
        }
        kept.push(item);
    }
    return { planned: kept, errors };
}

// ---------------------------------------------------------------------------
// Applying
// ---------------------------------------------------------------------------

type Done = {
    planned: Planned;
    /** Revision handles this change created. */
    revisions: AutomationHandle[];
    /**
     * The range the change was written over. A formatting revision answers
     * only the site it is anchored at, not the words it restyles.
     */
    target?: { paragraph: AutomationHandle; start: number; end: number };
    /** The paragraph an insertion made. */
    created?: AutomationHandle;
    deletedText: string;
    insertedText: string;
    targetText?: string;
};

const UNWRITABLE = "The text contains characters that cannot be written into the document.";

function refusal(error: unknown): string {
    if (!(error instanceof Refused)) throw error;
    if (error.code === "unsupported-revision") {
        return "This change touches a pending tracked change, in this paragraph or the one beside it (possibly one made earlier in this call). It cannot be made until the user accepts or rejects that change; tell them so rather than retrying.";
    }
    if (error.code === "unsupported-content") return UNWRITABLE;
    if (error.detail.includes("protected")) {
        return "This part of the document is protected and cannot be edited.";
    }
    return `The document could not take this edit (${error.code}).`;
}

function refsOf(revisions: readonly Revision[]): Set<string> {
    return new Set(revisions.map((revision) => revision.handle.ref));
}

/**
 * The model ranges of one paragraph that its accepted view omits whole:
 * pending deletions and link text.
 */
function hiddenRanges(
    session: Session,
    paragraph: AutomationHandle,
    revisions: readonly Revision[],
    view: string,
    model: string,
): [number, number][] {
    // A paragraph both read alike holds neither, and needs no looking up.
    if (view === model) return [];
    return [
        ...revisions
            .filter((revision) => revision.kind === "Delete")
            .map((revision): [number, number] => [
                revision.span.start.paragraph.ref === paragraph.ref ? revision.span.start.offset : 0,
                revision.span.end.paragraph.ref === paragraph.ref ? revision.span.end.offset : model.length,
            ]),
        ...session.linkRanges(paragraph, model.length),
    ];
}

function applyText(
    session: Session,
    paragraph: AutomationHandle,
    views: string[],
    item: Extract<Planned, { op: "replace" }>,
): Done | string {
    // New text that is nothing but characters the file cannot carry would
    // otherwise be written as no text at all: a deletion nobody asked for.
    if (item.inserted && !inlineText(item.inserted)) return UNWRITABLE;
    // A range that runs into someone's pending change is refused; the first
    // refusal accepts what it ran into, as the XML rewriter always has.
    for (let attempt = 0; ; attempt++) {
        const model = session.modelText(paragraph);
        const before = session.revisions({ paragraph });
        const view = views[item.para];
        const map = alignViewToModel(view, model, hiddenRanges(session, paragraph, before, view, model));
        const target = modelTarget(view, model.length, map, item.start, item.end, item.inserted);
        if (!target) return "This text sits inside a field or other content that cannot be edited here.";
        const text = inlineText(target.text);
        const span = {
            start: { paragraph, offset: target.start },
            end: { paragraph, offset: target.end },
        };
        const operation: AutomationOperation =
            target.end > target.start
                ? text
                    ? { op: "proposeReplacement", span, text, author: session.author }
                    : { op: "proposeDeletion", span, author: session.author }
                : { op: "proposeInsertion", span, text, where: "Before", author: session.author };
        if (target.end === target.start && !text) return "Empty edit.";
        const para = session.position(paragraph);
        try {
            session.run([operation]);
        } catch (error) {
            if (!(error instanceof Refused) || error.code !== "unsupported-revision" || attempt > 0) {
                return refusal(error);
            }
            const touching = before.filter((revision) => {
                if (revision.kind !== "Insert" && revision.kind !== "Delete") return false;
                const from = revision.span.start.paragraph.ref === paragraph.ref ? revision.span.start.offset : 0;
                const to = revision.span.end.paragraph.ref === paragraph.ref ? revision.span.end.offset : model.length;
                return from <= target.end && target.start <= to;
            });
            if (!touching.length) return refusal(error);
            for (const revision of touching) {
                const step: ReplayStep = {
                    op: "accept",
                    startPara: session.position(revision.span.start.paragraph),
                    start: revision.span.start.offset,
                    endPara: session.position(revision.span.end.paragraph),
                    end: revision.span.end.offset,
                    kind: revision.kind,
                };
                try {
                    session.run([{ op: "acceptRevision", revision: revision.handle }]);
                    session.steps.push(step);
                } catch (inner) {
                    // Its other half was accepted with the first one.
                    if (!(inner instanceof Refused)) throw inner;
                }
            }
            continue;
        }
        session.steps.push({ op: "text", para, start: target.start, end: target.end, text });
        const known = refsOf(before);
        const created = session.revisions({ paragraph }).filter((revision) => !known.has(revision.handle.ref));
        const deletedText = view.slice(target.viewStart, target.viewEnd);
        views[item.para] = view.slice(0, target.viewStart) + target.text + view.slice(target.viewEnd);
        return {
            planned: item,
            revisions: created.map((revision) => revision.handle),
            deletedText,
            insertedText: target.text,
        };
    }
}

function applyFormat(
    session: Session,
    paragraph: AutomationHandle,
    views: readonly string[],
    item: Extract<Planned, { op: "format" }>,
): Done | string {
    const model = session.modelText(paragraph);
    const before = session.revisions({ paragraph });
    const view = views[item.para];
    const map = alignViewToModel(view, model, hiddenRanges(session, paragraph, before, view, model));
    const target = modelTarget(view, model.length, map, item.start, item.end, "");
    if (!target || target.end <= target.start) {
        return "This text sits inside a field or other content that cannot be formatted here.";
    }
    const whole = item.start === 0 && item.end === view.length;
    const para = session.position(paragraph);
    try {
        session.track();
        session.run([
            {
                op: "setFont",
                span: whole
                    ? { paragraph }
                    : { start: { paragraph, offset: target.start }, end: { paragraph, offset: target.end } },
                font: fontWrite(item.font),
            },
        ]);
    } catch (error) {
        return refusal(error);
    }
    session.steps.push({ op: "format", para, start: target.start, end: target.end, whole, font: item.font });
    const known = refsOf(before);
    return {
        planned: item,
        revisions: session
            .revisions({ paragraph })
            .filter((revision) => !known.has(revision.handle.ref))
            .map((revision) => revision.handle),
        target: { paragraph, start: whole ? 0 : target.start, end: whole ? model.length : target.end },
        deletedText: "",
        insertedText: "",
        targetText: view.slice(item.start, item.end),
    };
}

function applyDeleteParagraph(
    session: Session,
    paragraph: AutomationHandle,
    views: readonly string[],
    item: Extract<Planned, { op: "delete_paragraph" }>,
): Done | string {
    const before = session.revisions({ paragraph });
    const para = session.position(paragraph);
    try {
        session.track();
        session.run([{ op: "deleteParagraph", paragraph }]);
        session.steps.push({ op: "delete_paragraph", para });
    } catch (error) {
        if (!(error instanceof Refused) || error.code !== "unsupported-capability") return refusal(error);
        // The last paragraph of the body or of a table cell has no following
        // paragraph to take its mark, so only its words can be struck.
        const length = session.modelText(paragraph).length;
        if (!length) return "This paragraph is already empty and is the last in its section, so it cannot be removed.";
        try {
            session.run([
                {
                    op: "proposeDeletion",
                    span: { start: { paragraph, offset: 0 }, end: { paragraph, offset: length } },
                    author: session.author,
                },
            ]);
        } catch (inner) {
            return refusal(inner);
        }
        session.steps.push({ op: "text", para, start: 0, end: length, text: "" });
    }
    const known = refsOf(before);
    return {
        planned: item,
        revisions: session
            .revisions({ paragraph })
            .filter((revision) => !known.has(revision.handle.ref))
            .map((revision) => revision.handle),
        deletedText: views[item.para],
        insertedText: "",
    };
}

/**
 * Consecutive paragraphs go as one deletion: the engine refuses a second
 * tracked deletion that would merge with the first, and one decision is also
 * what the reader is asked to make.
 */
function applyDeleteRun(
    session: Session,
    handles: readonly AutomationHandle[],
    views: readonly string[],
    run: Extract<Planned, { op: "delete_paragraph" }>[],
): Done | null {
    const first = handles[run[0].para];
    const lastIndex = run[run.length - 1].para;
    const last = handles[lastIndex];
    const next = handles[lastIndex + 1];
    const before = session.revisions({ paragraph: first });
    const para = session.position(first);
    const attempt = (end: "start" | "end"): boolean => {
        const until = end === "start" ? next : last;
        if (!until) return false;
        try {
            session.track();
            session.run([{
                op: "replaceSpan",
                span: { start: { paragraph: first, at: "start" }, end: { paragraph: until, at: end } },
                text: "",
            }]);
        } catch (error) {
            if (!(error instanceof Refused)) throw error;
            return false;
        }
        session.steps.push({ op: "delete_span", para, endPara: session.position(until), end });
        return true;
    };
    // Up to the next paragraph where there is one in the same container;
    // otherwise the last paragraph keeps its mark and loses its words.
    if (!attempt("start") && !attempt("end")) return null;
    const known = refsOf(before);
    return {
        planned: run[0],
        revisions: session
            .revisions({ paragraph: first })
            .filter((revision) => !known.has(revision.handle.ref))
            .map((revision) => revision.handle),
        deletedText: run.map((item) => views[item.para]).join("\n"),
        insertedText: "",
    };
}

const ALIGNMENTS = ["Left", "Centered", "Right", "Justified"] as const;
const DISTANCES = [
    "firstLineIndent", "leftIndent", "rightIndent", "lineSpacing", "spaceBefore", "spaceAfter",
] as const;

/**
 * Make a newly inserted paragraph look like another one: its style, spacing
 * and indents, its place in (or out of) a list, and its font.
 *
 * A new paragraph is a copy of the one it was inserted beside. That is right
 * for a clause among clauses and wrong for body text under a heading, so the
 * caller names the paragraph to match. On a paragraph whose own mark is the
 * pending insertion these writes are part of that insertion, not further
 * revisions. Each is best-effort: a refused one leaves that property as copied.
 */
function restyle(session: Session, created: AutomationHandle, like: AutomationHandle): void {
    const want = session.look(like);
    const have = session.look(created);
    const para = session.position(created);
    const attempt = (operation: AutomationOperation, step: ReplayStep) => {
        try {
            session.track();
            session.run([operation]);
            session.steps.push(step);
        } catch (error) {
            if (!(error instanceof Refused)) throw error;
        }
    };

    const format: ParagraphLook = {};
    if (want.format?.style && want.format.style !== have.format?.style) format.style = want.format.style;
    const alignment = ALIGNMENTS.find((value) => value === want.format?.alignment);
    if (alignment && alignment !== have.format?.alignment) format.alignment = alignment;
    for (const key of DISTANCES) {
        const value = want.format?.[key];
        if (typeof value === "number" && value !== have.format?.[key]) format[key] = value;
    }
    if (Object.keys(format).length) {
        attempt(
            { op: "setParagraphFormat", paragraph: { paragraph: created }, format },
            { op: "paragraph_format", para, format },
        );
    }

    if (want.listId !== null) {
        if (have.listId !== want.listId || have.level !== want.level) {
            attempt(
                { op: "attachToList", paragraph: created, listId: want.listId, level: want.level },
                { op: "list", para, listId: want.listId, level: want.level },
            );
        }
    } else if (have.listId !== null) {
        attempt({ op: "detachFromList", paragraph: created }, { op: "list", para, listId: null, level: 0 });
    }

    // An inherited value reads as null. A toggle the copy has and the model
    // paragraph lacks is switched off; a face or size it merely inherits
    // cannot be read, so the copied one stays.
    const font: FontChange = {};
    if (want.font?.name && want.font.name !== have.font?.name) font.family = want.font.name;
    if (typeof want.font?.size === "number" && want.font.size !== have.font?.size) font.size = want.font.size;
    if (!!want.font?.bold !== !!have.font?.bold) font.bold = !!want.font?.bold;
    if (!!want.font?.italic !== !!have.font?.italic) font.italic = !!want.font?.italic;
    const underlined = (value: string | null | undefined) => !!value && value !== "None";
    if (underlined(want.font?.underline) !== underlined(have.font?.underline)) {
        font.underline = underlined(want.font?.underline);
    }
    if (Object.keys(font).length) {
        const end = session.modelText(created).length;
        attempt(
            { op: "setFont", span: { paragraph: created }, font: fontWrite(font) },
            { op: "format", para, start: 0, end, whole: true, font },
        );
    }
}

function applyInsertParagraph(
    session: Session,
    item: Extract<Planned, { op: "insert_paragraph" }>,
    /** The existing paragraph the new one is created beside, and on which side. */
    beside: AutomationHandle,
    where: "before" | "after",
    /** The paragraph to match, when the new one should not look like `beside`. */
    like: AutomationHandle | null,
): Done | string {
    const text = inlineText(item.edit.text.trim());
    const before = session.revisions({ paragraph: beside });
    const para = session.position(beside);
    let created: AutomationHandle;
    try {
        session.track();
        const response = session.run([
            { op: "insertParagraph", anchor: { paragraph: beside }, where, text },
        ]);
        const value = response.results[0].status === "ok" ? response.results[0].value : null;
        if (value?.kind !== "handle") return "The document could not take this paragraph.";
        created = value.handle;
    } catch (error) {
        return refusal(error);
    }
    session.invalidateParagraphs();
    session.steps.push({ op: "insert_paragraph", para, where, text });
    if (like) restyle(session, created, like);
    const known = refsOf(before);
    const revisions = new Map<string, AutomationHandle>();
    for (const paragraph of [beside, created]) {
        for (const revision of session.revisions({ paragraph })) {
            if (!known.has(revision.handle.ref)) revisions.set(revision.handle.ref, revision.handle);
        }
    }
    return {
        planned: item,
        revisions: [...revisions.values()],
        // Formatting written onto the new paragraph belongs to this change.
        ...(like ? { target: { paragraph: created, start: 0, end: session.modelText(created).length } } : {}),
        created,
        deletedText: "",
        insertedText: item.edit.text.trim(),
    };
}

/**
 * Where each new paragraph is created. One that copies its anchor is placed
 * beside the anchor, which copies it exactly. One that must look like another
 * paragraph is created before the paragraph that follows the gap, because a
 * paragraph inserted before another carries its own mark and can be restyled
 * as part of its insertion; everything else bound for that gap goes the same
 * way, so the gap fills in the order the edits were written.
 */
function placeInserts(
    inserts: Extract<Planned, { op: "insert_paragraph" }>[],
    count: number,
    /** Each paragraph's container, or null when the tree could not be read. */
    containers: readonly string[] | null,
): { item: Extract<Planned, { op: "insert_paragraph" }>; beside: number; where: "before" | "after"; like: number | null }[] {
    const sameContainer = (a: number, b: number) =>
        a >= 0 && b < count && (!containers || containers[a] === containers[b]);
    const gaps = new Map<string, { previous: number | null; next: number | null; items: typeof inserts }>();
    for (const item of inserts) {
        const after = item.edit.position === "after";
        const previous = after ? item.para : sameContainer(item.para - 1, item.para) ? item.para - 1 : null;
        const next = after ? (sameContainer(item.para, item.para + 1) ? item.para + 1 : null) : item.para;
        const key = `${previous}|${next}`;
        const gap = gaps.get(key) ?? { previous, next, items: [] };
        gap.items.push(item);
        gaps.set(key, gap);
    }
    const out: ReturnType<typeof placeInserts> = [];
    for (const { previous, next, items } of gaps.values()) {
        if (!items.some((item) => item.like !== null) || !containers) {
            // Several paragraphs placed after one anchor go in reverse, so
            // they end up in the order they were asked for.
            const plain = (item: (typeof items)[number]) => ({
                item, beside: item.para, where: item.edit.position, like: item.like,
            });
            out.push(
                ...items.filter((item) => item.edit.position === "before").map(plain),
                ...items.filter((item) => item.edit.position === "after").reverse().map(plain),
            );
            continue;
        }
        const beside = next ?? previous!;
        const where = next !== null ? "before" : "after";
        const ordered = next !== null ? items : [...items].reverse();
        for (const item of ordered) {
            const look = item.like ?? item.para;
            out.push({ item, beside, where, like: look === beside ? null : look });
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// Revision ids
// ---------------------------------------------------------------------------

type Point = readonly [paragraph: number, offset: number];
const notAfter = (a: Point, b: Point) => a[0] < b[0] || (a[0] === b[0] && a[1] <= b[1]);

type ReviewItem = {
    revisionKind: string;
    markDirection?: string;
    author: string;
    date?: string;
    addresses: readonly { id: string }[];
    ranges: readonly {
        start: { paragraphId: string; offset: number };
        end: { paragraphId: string; offset: number };
    }[];
};

/** The saved package's revisions as the editor lists them, with body positions. */
function reviewItems(store: CoreStore, bytes: Uint8Array) {
    const opened = store.openHeadlessDocument(bytes);
    if (!opened.ok) return null;
    const part = opened.view.part();
    const root = store.bodyStoryRoot(part);
    const order = new Map<string, number>();
    if (root) store.storyParagraphs(root).forEach((node, index) => order.set(node.id, index));
    const items = (store.revisionItemsOf(part) as readonly ReviewItem[]).map((item) => ({
        item,
        ranges: item.ranges.flatMap((range) => {
            const start = order.get(range.start.paragraphId);
            const end = order.get(range.end.paragraphId);
            return start === undefined || end === undefined
                ? []
                : [{ start: [start, range.start.offset] as Point, end: [end, range.end.offset] as Point }];
        }),
    }));
    return items;
}

/** The node each body paragraph sits in (the body, a table cell, a control), in reading order. */
function paragraphContainers(store: CoreStore, bytes: Uint8Array, count: number): string[] | null {
    const opened = store.openHeadlessDocument(bytes);
    if (!opened.ok) return null;
    const root = store.bodyStoryRoot(opened.view.part());
    if (!root) return null;
    const ids = store.storyParagraphs(root).map((node) => node.id);
    if (ids.length !== count) return null;
    return ids.map((id) => id.slice(0, id.lastIndexOf(".")));
}

/**
 * Ordinary boundary insertions may only change which neighbour they copy when
 * both originally had identical, uniform properties. The automation look omits
 * some properties and conflates inherited and mixed values, so it cannot prove
 * this. Compare the existing parsed property nodes instead; unknown structures
 * and mixed runs are conservatively left for a later, independent call.
 */
function insertionCopyLooks(store: CoreStore, bytes: Buffer, count: number): (string | null)[] {
    const opened = store.openHeadlessDocument(new Uint8Array(bytes));
    if (!opened.ok) return [];
    const root = store.bodyStoryRoot(opened.view.part());
    if (!root) return [];
    const paragraphs = store.storyParagraphs(root);
    if (paragraphs.length !== count) return [];
    const properties = (value: unknown) => JSON.stringify(value, (key, item) => key === "id" ? undefined : item);
    return paragraphs.map((paragraph) => {
        if (!("children" in paragraph)) return null;
        if (paragraph.children.some((node) => node.kind !== "run" && node.kind !== "paragraphProperties")) return null;
        const runs = paragraph.children.filter((node) => node.kind === "run" && "children" in node);
        if (!runs.length) return null;
        const fonts = runs.map((run) => properties("children" in run ? run.children.find((node) => node.kind === "runProperties") ?? null : null));
        if (fonts.some((font) => font !== fonts[0])) return null;
        const format = paragraph.children.find((node) => node.kind === "paragraphProperties");
        // List membership/level have an explicit attach/detach operation in restyle.
        const nonList = format && "children" in format ? format.children.filter((node) => !("localName" in node) || node.localName !== "numPr") : [];
        return properties([nonList, fonts[0]]);
    });
}

function sideOf(item: ReviewItem): "ins" | "del" | "format" | null {
    if (item.revisionKind === "insert") return "ins";
    if (item.revisionKind === "delete") return "del";
    if (item.revisionKind === "format") return "format";
    if (item.revisionKind === "paragraphMark") {
        return item.markDirection === "insert" ? "ins" : item.markDirection === "delete" ? "del" : null;
    }
    return null;
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

async function legacyApply(
    bytes: Buffer,
    edits: readonly DocxEdit[],
    author: string | undefined,
): Promise<ApplyDocxEditsResult> {
    const substitutions: { index: number; edit: EditInput }[] = [];
    const errors: EditError[] = [];
    edits.forEach((edit, index) => {
        if (edit.type === undefined || edit.type === "replace") substitutions.push({ index, edit });
        else {
            errors.push({
                index,
                reason: "This document only supports text substitutions (find/replace edits).",
            });
        }
    });
    const result = await applyTrackedEdits(
        bytes,
        substitutions.map(({ edit }) => edit),
        { author },
    );
    const failed = new Set(result.errors.map((error) => error.index));
    const applied = substitutions.filter((_, position) => !failed.has(position));
    return {
        bytes: result.bytes,
        changes: result.changes.map((change, position) => ({
            ...change,
            index: applied[position]?.index ?? position,
            op: "replace" as const,
            wIds: [change.delId, change.insId].filter((id): id is string => !!id),
        })),
        errors: [
            ...errors,
            ...result.errors.map((error) => ({ ...error, index: substitutions[error.index].index })),
        ].sort((a, b) => a.index - b.index),
        replay: null,
    };
}

export async function applyDocxEdits(
    bytes: Buffer,
    edits: readonly DocxEdit[],
    opts?: { author?: string },
): Promise<ApplyDocxEditsResult> {
    const author = opts?.author ?? "Mike";
    let core: Awaited<ReturnType<typeof loadCore>>;
    let session: Session;
    let views: string[];
    try {
        core = await loadCore();
        const opened = core.automation.createServerAutomationHost(new Uint8Array(bytes));
        if (!opened.ok) return legacyApply(bytes, edits, opts?.author);
        session = Session.open(opened.host, author);
        views = await readDocxParagraphTexts(bytes);
        // The accepted view and the engine must agree on what the paragraphs
        // are, or a located edit would land in the wrong one.
        if (views.length !== session.paragraphs().length) {
            opened.host.dispose();
            return legacyApply(bytes, edits, opts?.author);
        }
    } catch (error) {
        logError("docx-edit-engine", safeError(error));
        return legacyApply(bytes, edits, opts?.author);
    }

    try {
        const startedAt = new Date(Date.now() - 1000).toISOString();
        const { planned, errors } = plan(views, edits);
        const originalLengths = views.map((view) => view.length);
        const handles = [...session.paragraphs()];
        const done: Done[] = [];
        const record = (item: Planned, outcome: Done | string) => {
            if (typeof outcome === "string") errors.push({ index: item.index, reason: outcome });
            else done.push(outcome);
        };

        // Text and font edits first, last to first within a paragraph so an
        // earlier range is never moved by a later one. Paragraph structure
        // changes after, so the positions above are the document's own.
        const inline = planned
            .filter((item): item is Extract<Planned, { op: "replace" | "format" }> =>
                item.op === "replace" || item.op === "format")
            .sort((a, b) => a.para - b.para || b.start - a.start);
        for (const item of inline) {
            record(
                item,
                item.op === "replace"
                    ? applyText(session, handles[item.para], views, item)
                    : applyFormat(session, handles[item.para], views, item),
            );
        }
        const deletions = planned
            .filter((item): item is Extract<Planned, { op: "delete_paragraph" }> => item.op === "delete_paragraph")
            .sort((a, b) => a.para - b.para);
        for (let from = 0; from < deletions.length; ) {
            let to = from + 1;
            while (to < deletions.length && deletions[to].para === deletions[to - 1].para + 1) to++;
            const run = deletions.slice(from, to);
            from = to;
            const merged = run.length > 1 ? applyDeleteRun(session, handles, views, run) : null;
            if (merged) done.push(merged);
            else for (const item of run) record(item, applyDeleteParagraph(session, handles[item.para], views, item));
        }
        const inserts = planned.filter(
            (item): item is Extract<Planned, { op: "insert_paragraph" }> => item.op === "insert_paragraph",
        );
        // Inserting after an edited paragraph can merge its revision with the
        // paragraph mark. Use the existing before-next/copy-look path instead.
        const touchedEnds = new Set(done.filter(({ planned: item }) =>
            item.op === "delete_paragraph" ||
            ((item.op === "replace" || item.op === "format") && item.end === originalLengths[item.para]),
        ).map(({ planned: item }) => item.para));
        const containers = inserts.some((item) => item.like !== null || touchedEnds.has(item.para))
            ? paragraphContainers(core.store, new Uint8Array(bytes), handles.length)
            : null;
        const copyLooks = inserts.some((item) => item.like === null && item.edit.position === "after" && touchedEnds.has(item.para))
            ? insertionCopyLooks(core.store, bytes, handles.length) : [];
        const safeInserts = inserts.flatMap((item) => {
            if (item.edit.position !== "after" || !touchedEnds.has(item.para)) return [item];
            if (!containers || item.para + 1 >= handles.length || containers[item.para] !== containers[item.para + 1]) {
                errors.push({ index: item.index, reason: "This paragraph insertion touches another edit. Apply it in a later call after reviewing that edit." });
                return [];
            }
            const partialFont = done.some(({ planned: edit }) => edit.op === "format" && edit.para === item.para &&
                (edit.start !== 0 || edit.end !== originalLengths[edit.para]));
            // Original looks do not describe a neighbour formatted in this call.
            // Only identical whole-paragraph writes preserve their equivalence;
            // partial or differing writes cannot prove the current copy faithful.
            const formats = done.flatMap(({ planned: edit }) => edit.op === "format" ? [edit] : []);
            const changedCopy = formats.some((edit) => edit.para === item.para + 1 &&
                (edit.start !== 0 || edit.end !== originalLengths[edit.para] || !formats.some((anchor) =>
                    anchor.para === item.para && anchor.start === 0 && anchor.end === originalLengths[anchor.para] &&
                    Object.keys(anchor.edit.font).length === Object.keys(edit.edit.font).length &&
                    Object.entries(anchor.edit.font).every(([key, value]) =>
                        edit.edit.font[key as keyof FontChange] === value))));
            if (item.like === null && (partialFont || changedCopy || !copyLooks[item.para] || copyLooks[item.para] !== copyLooks[item.para + 1])) {
                errors.push({ index: item.index, reason: "This paragraph insertion cannot safely preserve its anchor's formatting beside another edit. Apply it in a later call after reviewing that edit." });
                return [];
            }
            return [{ ...item, like: item.like ?? item.para }];
        });
        for (const { item, beside, where, like } of placeInserts(safeInserts, handles.length, containers)) {
            record(
                item,
                applyInsertParagraph(session, item, handles[beside], where, like === null ? null : handles[like]),
            );
        }
        session.untrack();

        if (!done.length) {
            session.host.dispose();
            return { bytes, changes: [], errors: errors.sort((a, b) => a.index - b.index), replay: null };
        }

        // Where each change's revisions ended up, then the ids the file gives them.
        session.invalidateParagraphs();
        const final = new Map(session.revisions({ body: session.body }).map((revision) => [revision.handle.ref, revision]));
        const textDigest = createHash("sha256").update(session.bodyText(), "utf8").digest("hex");
        const saved = session.host.save();
        if (!saved.ok) throw new Error("docx host could not save");
        const spansOf = (item: Done) => [
            ...item.revisions.flatMap((handle) => {
                const revision = final.get(handle.ref);
                if (!revision) return [];
                return [{
                    start: [session.position(revision.span.start.paragraph), revision.span.start.offset] as Point,
                    end: [session.position(revision.span.end.paragraph), revision.span.end.offset] as Point,
                }];
            }),
            ...(item.target && item.revisions.length
                ? [{
                      start: [session.position(item.target.paragraph), item.target.start] as Point,
                      end: [session.position(item.target.paragraph), item.target.end] as Point,
                  }]
                : []),
        ];
        const spans = new Map(done.map((item) => [item, spansOf(item)]));
        const placed = new Map(
            done.flatMap((item) => (item.created ? [[item, session.position(item.created)] as const] : [])),
        );
        session.host.dispose();
        const items = reviewItems(core.store, saved.bytes) ?? [];

        type Ids = { ins: string[]; del: string[]; format: string[] };
        const idsOf = (group: readonly Done[]): Ids => {
            const within = group.flatMap((item) => spans.get(item) ?? []);
            const ids: Ids = { ins: [], del: [], format: [] };
            for (const { item: review, ranges } of items) {
                const side = sideOf(review);
                if (!side || review.author !== author || !ranges.length) continue;
                if (review.date && review.date < startedAt) continue;
                const inside = ranges.every((range) =>
                    within.some((span) => notAfter(span.start, range.start) && notAfter(range.end, span.end)));
                if (!inside) continue;
                for (const address of review.addresses) {
                    if (!ids[side].includes(address.id)) ids[side].push(address.id);
                }
            }
            return ids;
        };
        const all = (ids: Ids) => [...new Set([...ids.del, ...ids.ins, ...ids.format])];

        // Paragraphs inserted one after another are a single insertion to the
        // engine: whichever of them is accepted or rejected, all of them go.
        // They are one change here too, as consecutive deletions are. Ones the
        // file does keep apart, each with ids of its own, stay separate.
        const groups: Done[][] = done.filter((item) => !placed.has(item)).map((item) => [item]);
        const inserted = done.filter((item) => placed.has(item)).sort((a, b) => placed.get(a)! - placed.get(b)!);
        for (let from = 0; from < inserted.length; ) {
            let to = from + 1;
            while (to < inserted.length && placed.get(inserted[to])! === placed.get(inserted[to - 1])! + 1) to++;
            const run = inserted.slice(from, to);
            from = to;
            const own = run.map((item) => all(idsOf([item])));
            const apart = own.every((ids, at) =>
                ids.length > 0 && own.every((others, index) => index === at || !others.some((id) => ids.includes(id))));
            if (apart) groups.push(...run.map((item) => [item]));
            else groups.push(run);
        }

        const changes: DocxAppliedChange[] = groups.map((group) => {
            const [item] = group;
            const ids = idsOf(group);
            const edit = item.planned.edit;
            return {
                index: item.planned.index,
                id: `mike-${item.planned.index}-${Date.now()}`,
                op: item.planned.op,
                delId: ids.del[0],
                insId: ids.ins[0] ?? ids.format[0],
                wIds: all(ids),
                deletedText: item.deletedText,
                insertedText: group.length > 1 ? group.map((member) => member.insertedText).join("\n") : item.insertedText,
                contextBefore: "context_before" in edit ? (edit.context_before ?? "") : "",
                contextAfter: "context_after" in edit ? (edit.context_after ?? "") : "",
                reason: edit.reason,
                ...(item.targetText !== undefined ? { targetText: item.targetText } : {}),
                ...(item.planned.op === "format" ? { font: item.planned.font } : {}),
            };
        });
        // A card must own a real, independent decision. Do not publish the
        // saved bytes (or fall back to substitutions) if ownership is unclear.
        const ids = changes.flatMap((change) => change.wIds);
        if (changes.some((change) => !change.wIds.length) || new Set(ids).size !== ids.length) {
            return {
                bytes, changes: [], replay: null,
                errors: [...errors, ...planned.filter((item) => !errors.some((error) => error.index === item.index)).map((item) => ({
                    index: item.index,
                    reason: "These edits could not be kept as independent tracked changes. Apply them separately after reviewing the earlier change.",
                }))].sort((a, b) => a.index - b.index),
            };
        }
        changes.sort((a, b) => a.index - b.index);
        return {
            bytes: Buffer.from(saved.bytes),
            changes,
            errors: errors.sort((a, b) => a.index - b.index),
            replay: { author, steps: session.steps, textDigest },
        };
    } catch (error) {
        // Nothing has been published: the caller still holds the source bytes.
        try {
            session.host.dispose();
        } catch {
            /* already released */
        }
        logError("docx-edit-engine", safeError(error));
        return legacyApply(bytes, edits, opts?.author);
    }
}

/**
 * Accept or reject the revisions carrying any of `wIds`, as whole decisions:
 * a replacement's two halves, or a paragraph's words and its mark, go
 * together. Returns `found: false`, and the bytes untouched, when none remain.
 */
export async function resolveDocxRevisions(
    bytes: Buffer,
    wIds: readonly string[],
    mode: "accept" | "reject",
): Promise<{ bytes: Buffer; found: boolean }> {
    const wanted = new Set(wIds.map(String));
    try {
        const core = await loadCore();
        const items = reviewItems(core.store, new Uint8Array(bytes));
        const opened = items && core.automation.createServerAutomationHost(new Uint8Array(bytes));
        if (!items || !opened || !opened.ok) return resolveTrackedChange(bytes, [...wanted], mode);
        const targets = items.filter(
            ({ item, ranges }) => ranges.length > 0 && item.addresses.some((address) => wanted.has(address.id)),
        );
        if (!targets.length) {
            opened.host.dispose();
            // Ids the editor does not list may still be plain wrappers.
            return resolveTrackedChange(bytes, [...wanted], mode);
        }
        const session = Session.open(opened.host, "");
        const revisions = session.revisions({ body: session.body }).map((revision) => ({
            revision,
            start: [session.position(revision.span.start.paragraph), revision.span.start.offset] as Point,
            end: [session.position(revision.span.end.paragraph), revision.span.end.offset] as Point,
        }));
        let resolved = 0;
        for (const { item, ranges } of targets) {
            const matches = revisions.filter(
                ({ revision, start, end }) =>
                    revision.author === item.author &&
                    ranges.some((range) => notAfter(start, range.start) && notAfter(range.end, end)),
            );
            for (const { revision } of matches) {
                try {
                    session.run([
                        { op: mode === "accept" ? "acceptRevision" : "rejectRevision", revision: revision.handle },
                    ]);
                    resolved++;
                } catch (error) {
                    // Resolved already as the other half of an earlier decision.
                    if (!(error instanceof Refused)) throw error;
                }
            }
        }
        if (!resolved) {
            opened.host.dispose();
            return resolveTrackedChange(bytes, [...wanted], mode);
        }
        const saved = opened.host.save();
        opened.host.dispose();
        if (!saved.ok) throw new Error("docx host could not save");
        return { bytes: Buffer.from(saved.bytes), found: true };
    } catch (error) {
        logError("docx-edit-engine", safeError(error));
        return resolveTrackedChange(bytes, [...wanted], mode);
    }
}
