import { createBrowserAutomationHost } from "@docx-editor.dev/core/editor";
import type { DocxEditorInstance } from "@docx-editor.dev/core/editor";
import type { Editor } from "@docx-editor.dev/core/contracts/editor";
import type { DocEditReplay, DocEditReplayStep, EditFont } from "@mike/contracts";

type Host = ReturnType<typeof createBrowserAutomationHost>;
type Batch = Parameters<Host["execute"]>[0];
type Operation = Batch["operations"][number];
type Response = ReturnType<Host["execute"]>;
type Handle = Extract<
    Extract<Response["results"][number], { status: "ok" }>["value"],
    { kind: "handle" }
>["handle"];

/** A step the live document would not take; nothing of the edit is kept. */
class Refused extends Error {}

async function sha256(text: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fontOf(font: EditFont) {
    return {
        ...(font.family ? { name: font.family } : {}),
        ...(font.size !== undefined ? { size: font.size } : {}),
        ...(font.bold !== undefined ? { bold: font.bold } : {}),
        ...(font.italic !== undefined ? { italic: font.italic } : {}),
        ...(font.underline !== undefined ? { underline: font.underline ? "Single" : "None" } : {}),
    };
}

/**
 * Make an assistant edit in the open editor, as the server made it in the
 * stored file, so it becomes part of the reader's undo history instead of a
 * reload that resets it.
 *
 * The steps were logged by the same engine at the same version over the same
 * bytes, so they are run as written. The result is still checked: the body
 * must read exactly as the server's does, and every revision id the chat's
 * cards name must exist. Anything else is undone and reported as `false`, and
 * the caller falls back to loading the server's file. If the undo does not
 * put the document back as it was, this throws: the caller must then discard
 * the editor rather than let a half-made edit be saved.
 *
 * The caller owns the preconditions: the editor holds the bytes the edit was
 * made against, with no unsaved change of its own.
 */
export async function replayDocEdit(
    editor: Editor,
    replay: DocEditReplay,
    revisionIds: readonly string[],
): Promise<boolean> {
    if (!replay.steps.length) return false;
    const instance = editor as DocxEditorInstance;
    const host = createBrowserAutomationHost(instance);
    // One gesture: a single undo takes the whole edit back.
    const group = instance.beginHistoryGroup?.();
    const grouped = group ? host.beginHistoryGroupRun?.(group) : null;
    // Document writes that committed: what an undo has to take back. The
    // tracking-mode switches around them are not history entries.
    let commits = 0;
    const read = (operations: Operation[]) => {
        const response = host.execute({ operations });
        if (!response.ok) throw new Refused();
        return response.results.map((result) => (result.status === "ok" ? result.value : null));
    };
    const send = (operations: Operation[]) =>
        grouped ? grouped.execute({ operations }) : host.execute({ operations });
    const write = (operations: Operation[]) => {
        const response = send(operations);
        if (!response?.ok) throw new Refused();
        if (response.changed) commits += 1;
        return response.results.map((result) => (result.status === "ok" ? result.value : null));
    };
    let bodyText: (() => string) | null = null;
    let before = "";
    const undo = () => {
        grouped?.finish();
        group?.end();
        for (let count = grouped ? Math.min(commits, 1) : commits; count > 0; count--) {
            editor.exec({ type: "undo" });
        }
        if (commits && bodyText && bodyText() !== before) {
            throw new Error("docx replay could not be undone");
        }
    };

    try {
        const [document] = read([{ op: "getDocument" }]);
        if (document?.kind !== "handle") throw new Refused();
        const [body] = read([{ op: "getBody", document: document.handle }]);
        if (body?.kind !== "handle") throw new Refused();
        bodyText = () => {
            const [text] = read([{ op: "getText", target: body.handle, projection: "allMarkup" }]);
            return text?.kind === "text" ? text.text : "";
        };
        before = bodyText();
        const paragraphs = (): readonly Handle[] => {
            const [list] = read([{ op: "getParagraphs", body: body.handle }]);
            return list?.kind === "handles" ? list.handles : [];
        };
        const [mode] = read([{ op: "getChangeTrackingMode" }]);
        const tracked = mode?.kind === "text" && mode.text !== "Off";
        // Paragraph and font writes are revisions only while tracking is on;
        // a reader who is not suggesting gets their own mode back afterwards.
        const tracking = (operations: Operation[]) => {
            if (tracked) return write(operations);
            if (!send([{ op: "setChangeTrackingMode", mode: "TrackMineOnly", author: replay.author }])?.ok) {
                throw new Refused();
            }
            try {
                return write(operations);
            } finally {
                send([{ op: "setChangeTrackingMode", mode: "Off" }]);
            }
        };
        const run = (step: DocEditReplayStep) => {
            const all = paragraphs();
            if (step.op === "accept") {
                const first = all[step.startPara];
                const last = all[step.endPara];
                if (!first || !last) throw new Refused();
                const [listed] = read([{
                    op: "getRevisions",
                    scope: {
                        start: { paragraph: first, offset: step.start },
                        end: { paragraph: last, offset: step.end },
                    },
                }]);
                for (const revision of listed?.kind === "handles" ? listed.handles : []) {
                    const [kind, range] = read([
                        { op: "getRevisionType", revision },
                        { op: "getRevisionRange", revision },
                    ]);
                    if (kind?.kind !== "text" || kind.text !== step.kind || range?.kind !== "span") continue;
                    if (range.span.start.offset !== step.start || range.span.end.offset !== step.end) continue;
                    write([{ op: "acceptRevision", revision }]);
                }
                return;
            }
            const paragraph = all[step.para];
            if (!paragraph) throw new Refused();
            if (step.op === "text") {
                const span = {
                    start: { paragraph, offset: step.start },
                    end: { paragraph, offset: step.end },
                };
                write([
                    step.end > step.start
                        ? step.text
                            ? { op: "proposeReplacement", span, text: step.text, author: replay.author }
                            : { op: "proposeDeletion", span, author: replay.author }
                        : { op: "proposeInsertion", span, text: step.text, where: "Before", author: replay.author },
                ]);
            } else if (step.op === "insert_paragraph") {
                tracking([{ op: "insertParagraph", anchor: { paragraph }, where: step.where, text: step.text }]);
            } else if (step.op === "paragraph_format") {
                tracking([{ op: "setParagraphFormat", paragraph: { paragraph }, format: step.format }]);
            } else if (step.op === "list") {
                tracking([
                    step.listId === null
                        ? { op: "detachFromList", paragraph }
                        : { op: "attachToList", paragraph, listId: step.listId, level: step.level },
                ]);
            } else if (step.op === "delete_paragraph") {
                tracking([{ op: "deleteParagraph", paragraph }]);
            } else if (step.op === "delete_span") {
                const until = all[step.endPara];
                if (!until) throw new Refused();
                tracking([{
                    op: "replaceSpan",
                    span: { start: { paragraph, at: "start" }, end: { paragraph: until, at: step.end } },
                    text: "",
                }]);
            } else {
                tracking([{
                    op: "setFont",
                    span: step.whole
                        ? { paragraph }
                        : { start: { paragraph, offset: step.start }, end: { paragraph, offset: step.end } },
                    font: fontOf(step.font),
                }]);
            }
        };
        for (const step of replay.steps) run(step);

        const digest = await sha256(bodyText());
        const present = new Set(
            editor.getReviewItems({ placement: false }).flatMap((placed) =>
                placed.kind === "revision" ? placed.item.addresses.map((address) => address.id) : []),
        );
        if (digest !== replay.text_digest || !revisionIds.every((id) => present.has(id))) throw new Refused();
        grouped?.finish();
        group?.end();
        return true;
    } catch (error) {
        undo();
        if (error instanceof Refused) return false;
        throw error;
    } finally {
        // A grouped run that ends normally was closed above; this is for a throw.
        grouped?.finish();
        group?.end();
        host.dispose();
    }
}
