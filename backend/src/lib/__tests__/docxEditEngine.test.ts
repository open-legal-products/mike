import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import {
    AlignmentType,
    Document,
    ExternalHyperlink,
    HeadingLevel,
    InsertedTextRun,
    LevelFormat,
    Packer,
    Paragraph,
    Tab,
    Table,
    TableCell,
    TableRow,
    TextRun,
} from "docx";
import {
    alignViewToModel,
    applyDocxEdits,
    resolveDocxRevisions,
    type DocxEdit,
    type DocxEditReplay,
} from "../docxEditEngine";
import { extractDocxBodyText } from "../docxTrackedChanges";

const AUTHOR = "Test Author";

const clause = (text: string, level = 0) =>
    new Paragraph({
        numbering: { reference: "clauses", level },
        children: [new TextRun({ text, font: "Arial", size: 22 })],
    });

/** A real package: the engine refuses anything less. */
async function docxOf(children: Paragraph[]): Promise<Buffer> {
    return Packer.toBuffer(
        new Document({
            numbering: {
                config: [{
                    reference: "clauses",
                    levels: [
                        { level: 0, format: LevelFormat.DECIMAL, text: "%1.", alignment: AlignmentType.START },
                        { level: 1, format: LevelFormat.DECIMAL, text: "%1.%2", alignment: AlignmentType.START },
                    ],
                }],
            },
            sections: [{ children }],
        }),
    );
}

const agreement = () =>
    docxOf([
        new Paragraph({ text: "Services Agreement", heading: HeadingLevel.HEADING_1 }),
        clause("Definitions apply to this agreement."),
        clause("The Supplier shall deliver the goods."),
        clause("Delivery is to the premises.", 1),
        clause("The Buyer shall pay the fee."),
        clause("Governing law is England."),
    ]);

async function bodyXml(bytes: Buffer): Promise<string> {
    const zip = await JSZip.loadAsync(bytes);
    const xml = await zip.file("word/document.xml")!.async("string");
    return xml.slice(xml.indexOf("<w:body>"));
}

/** Each body paragraph's XML, in order. */
async function paragraphsXml(bytes: Buffer): Promise<string[]> {
    return (await bodyXml(bytes)).split(/(?=<w:p[ >])/).filter((part) => part.startsWith("<w:p"));
}

/**
 * Runs a replay log against a fresh engine session over the source bytes, the
 * way the web editor does against its live one, and answers the text digest.
 */
async function replayDigest(source: Buffer, replay: DocxEditReplay, inspect?: (bytes: Buffer) => Promise<void>): Promise<string> {
    const { createServerAutomationHost } = await import("@docx-editor.dev/core/automation");
    const opened = createServerAutomationHost(new Uint8Array(source));
    if (!opened.ok) throw new Error("fixture refused");
    const host = opened.host;
    const run = (operations: Parameters<typeof host.execute>[0]["operations"]) => {
        const response = host.execute({ operations });
        if (!response.ok) throw new Error(`replay refused: ${JSON.stringify(response.results)}`);
        return response.results.map((result) => (result.status === "ok" ? result.value : null));
    };
    const [doc] = run([{ op: "getDocument" }]);
    if (doc?.kind !== "handle") throw new Error("no document");
    const [body] = run([{ op: "getBody", document: doc.handle }]);
    if (body?.kind !== "handle") throw new Error("no body");
    const paragraphs = () => {
        const [list] = run([{ op: "getParagraphs", body: body.handle }]);
        return list?.kind === "handles" ? list.handles : [];
    };
    for (const step of replay.steps) {
        const all = paragraphs();
        if (step.op === "accept") {
            const span = {
                start: { paragraph: all[step.startPara], offset: step.start },
                end: { paragraph: all[step.endPara], offset: step.end },
            };
            const [listed] = run([{ op: "getRevisions", scope: span }]);
            for (const revision of listed?.kind === "handles" ? listed.handles : []) {
                const [kind, range] = run([
                    { op: "getRevisionType", revision },
                    { op: "getRevisionRange", revision },
                ]);
                if (kind?.kind !== "text" || kind.text !== step.kind || range?.kind !== "span") continue;
                if (range.span.start.offset !== step.start || range.span.end.offset !== step.end) continue;
                host.execute({ operations: [{ op: "acceptRevision", revision }] });
            }
            continue;
        }
        const paragraph = all[step.para];
        if (step.op === "delete_span") {
            run([{ op: "setChangeTrackingMode", mode: "TrackMineOnly", author: replay.author }]);
            run([{
                op: "replaceSpan",
                span: { start: { paragraph, at: "start" }, end: { paragraph: all[step.endPara], at: step.end } },
                text: "",
            }]);
            run([{ op: "setChangeTrackingMode", mode: "Off" }]);
            continue;
        }
        if (step.op === "text") {
            const span = {
                start: { paragraph, offset: step.start },
                end: { paragraph, offset: step.end },
            };
            run([
                step.end > step.start
                    ? step.text
                        ? { op: "proposeReplacement", span, text: step.text, author: replay.author }
                        : { op: "proposeDeletion", span, author: replay.author }
                    : { op: "proposeInsertion", span, text: step.text, where: "Before", author: replay.author },
            ]);
            continue;
        }
        run([{ op: "setChangeTrackingMode", mode: "TrackMineOnly", author: replay.author }]);
        if (step.op === "insert_paragraph") {
            run([{ op: "insertParagraph", anchor: { paragraph }, where: step.where, text: step.text }]);
        } else if (step.op === "paragraph_format") {
            run([{ op: "setParagraphFormat", paragraph: { paragraph }, format: step.format }]);
        } else if (step.op === "list") {
            run([
                step.listId === null
                    ? { op: "detachFromList", paragraph }
                    : { op: "attachToList", paragraph, listId: step.listId, level: step.level },
            ]);
        } else if (step.op === "delete_paragraph") {
            run([{ op: "deleteParagraph", paragraph }]);
        } else {
            run([{
                op: "setFont",
                span: step.whole
                    ? { paragraph }
                    : { start: { paragraph, offset: step.start }, end: { paragraph, offset: step.end } },
                font: {
                    ...(step.font.family ? { name: step.font.family } : {}),
                    ...(step.font.size !== undefined ? { size: step.font.size } : {}),
                    ...(step.font.bold !== undefined ? { bold: step.font.bold } : {}),
                    ...(step.font.italic !== undefined ? { italic: step.font.italic } : {}),
                    ...(step.font.underline !== undefined
                        ? { underline: step.font.underline ? "Single" : "None" }
                        : {}),
                },
            }]);
        }
        run([{ op: "setChangeTrackingMode", mode: "Off" }]);
    }
    const [text] = run([{ op: "getText", target: body.handle, projection: "allMarkup" }]);
    if (inspect) {
        const saved = host.save();
        if (!saved.ok) throw new Error("replay save refused");
        await inspect(Buffer.from(saved.bytes));
    }
    host.dispose();
    return createHash("sha256").update(text?.kind === "text" ? text.text : "", "utf8").digest("hex");
}

describe("alignViewToModel", () => {
    it("is the identity when both texts agree", () => {
        expect([...alignViewToModel("abc", "abc", [])]).toEqual([0, 1, 2]);
    });

    it("skips what only the model counts: pending deletions, tabs and placeholders", () => {
        // "ten" is a pending deletion; the tab and the placeholder have no
        // character in the accepted view.
        const model = "Fee\tis tentwelve￼ dollars";
        const map = alignViewToModel("Feeis twelve dollars", model, [[7, 10]]);
        expect(model[map[3]]).toBe("i");
        expect(model.slice(map[6], map[11] + 1)).toBe("twelve");
        expect(model[map[12]]).toBe(" ");
    });

    it("leaves text only the accepted view spells out unmapped", () => {
        // A field's cached result is one placeholder in the model.
        const map = alignViewToModel("See Section 4.2 below for more detail", "See ￼ below for more detail", []);
        expect([...map.slice(0, 4)]).toEqual([0, 1, 2, 3]);
        expect([...map.slice(4, 15)]).toEqual(new Array(11).fill(-1));
        expect(map[15]).toBe(5);
    });
});

describe("applyDocxEdits", () => {
    describe("independent paragraph-boundary decisions", () => {
        const anchor = "The Supplier shall deliver the goods.";
        const addition = "The Supplier shall maintain insurance.";
        const cases: { name: string; edits: DocxEdit[]; accepted: string }[] = [
            { name: "format", edits: [{ type: "format", find: anchor, context_before: "", context_after: "", font: { bold: true } }], accepted: anchor },
            { name: "inline insertion", edits: [{ find: anchor, replace: anchor + " Promptly.", context_before: "", context_after: "" }], accepted: anchor + " Promptly." },
            { name: "replacement ending at the mark", edits: [{ find: "goods.", replace: "services!", context_before: "", context_after: "" }], accepted: "The Supplier shall deliver the services!" },
            { name: "paragraph deletion", edits: [{ type: "delete_paragraph", anchor }], accepted: "" },
            { name: "consecutive deletions", edits: [{ type: "delete_paragraph", anchor }, { type: "delete_paragraph", anchor: "Delivery is to the premises." }], accepted: "" },
        ];
        for (const entry of cases) for (const reverse of [false, true]) {
            it(`${entry.name}, ${reverse ? "insertion requested first" : "insertion requested last"}`, async () => {
                const source = await agreement();
                const insert: DocxEdit = { type: "insert_paragraph", anchor: entry.edits.length === 2 ? "Delivery is to the premises." : anchor, position: "after", text: addition };
                const made = await applyDocxEdits(source, reverse ? [insert, ...entry.edits] : [...entry.edits, insert], { author: AUTHOR });
                if (!made.changes.length) {
                    // A deletion run can still merge with the adjacent mark;
                    // that whole call must fail closed, not leave ghost edits.
                    expect(entry.name).toBe("consecutive deletions");
                    expect(made.bytes).toBe(source);
                    expect(made.replay).toBeNull();
                    expect(made.errors.map((error) => error.index).sort()).toEqual(entry.edits.length === 2 ? [0, 1, 2] : [0, 1]);
                    return;
                }
                expect(made.errors).toEqual([]);
                expect(made.changes).toHaveLength(2);
                const first = made.changes.find((c) => c.op !== "insert_paragraph")!;
                const second = made.changes.find((c) => c.op === "insert_paragraph")!;
                expect(first.wIds.length).toBeGreaterThan(0);
                expect(second.wIds.length).toBeGreaterThan(0);
                expect(first.wIds.some((id) => second.wIds.includes(id))).toBe(false);
                await expect(replayDigest(source, made.replay!)).resolves.toBe(made.replay!.textDigest);
                const insertedXml = (await paragraphsXml(made.bytes)).find((xml) => xml.includes(addition))!;
                expect(insertedXml).toContain('<w:numId');
                expect(insertedXml).toContain('<w:ilvl w:val="0"/>');
                expect(insertedXml).toContain('<w:sz w:val="22"/>');
                for (const mode of ["accept", "reject"] as const) for (const insertMode of ["accept", "reject"] as const) for (const insertionFirst of [false, true]) {
                    let bytes = made.bytes;
                    const decisions = insertionFirst ? [[second, insertMode], [first, mode]] as const : [[first, mode], [second, insertMode]] as const;
                    for (const [change, decision] of decisions) {
                        const ids = [change.delId, change.insId].filter((id): id is string => !!id);
                        const resolved = await resolveDocxRevisions(bytes, ids, decision);
                        expect(resolved.found).toBe(true);
                        bytes = resolved.bytes;
                    }
                    const text = await extractDocxBodyText(bytes);
                    expect(text.includes(addition)).toBe(insertMode === "accept");
                    if (mode === "reject") expect(text).toContain(anchor);
                    else if (entry.accepted) expect(text).toContain(entry.accepted);
                    else expect(text).not.toContain(anchor);
                    if (entry.name === "format") {
                        const xml = (await paragraphsXml(bytes)).find((p) => p.includes(anchor))!;
                        expect(xml.includes('<w:b/>')).toBe(mode === "accept");
                    }
                    expect(await bodyXml(bytes)).not.toMatch(/<w:(?:ins|del|rPrChange|pPrChange)\b/);
                }
            });
        }
        it("refuses inherited anchor look against an explicit neighbour without ghost content", async () => {
            const source = await docxOf([
                new Paragraph(anchor),
                new Paragraph({ spacing: { after: 480 }, children: [new TextRun({ text: "Next clause.", font: "Times New Roman", size: 36 })] }),
            ]);
            const sourceXml = await paragraphsXml(source);
            expect(sourceXml[0]).not.toMatch(/w:rFonts|w:sz|w:spacing/);
            expect(sourceXml[1]).toContain('w:after="480"');
            const made = await applyDocxEdits(source, [
                { type: "format", find: anchor, context_before: "", context_after: "", font: { bold: true } },
                { type: "insert_paragraph", anchor, position: "after", text: addition },
            ], { author: AUTHOR });
            expect(made.errors).toEqual([expect.objectContaining({ index: 1, reason: expect.stringContaining("formatting") })]);
            expect(made.changes).toHaveLength(1);
            expect(made.changes[0].op).toBe("format");
            expect(await bodyXml(made.bytes)).not.toContain(addition);
            expect(made.replay).not.toBeNull();
            expect(made.replay!.steps.some((step) => step.op === "insert_paragraph")).toBe(false);
            await expect(replayDigest(source, made.replay!)).resolves.toBe(made.replay!.textDigest);
            for (const mode of ["accept", "reject"] as const) {
                const resolved = await resolveDocxRevisions(made.bytes, made.changes[0].wIds, mode);
                expect(resolved.found).toBe(true);
                const xml = (await paragraphsXml(resolved.bytes))[0];
                expect(xml.includes("<w:b/>")).toBe(mode === "accept");
                expect(xml).not.toMatch(/w:rFonts|w:sz|w:spacing/);
            }
        });
        for (const variant of ["family", "size", "spacing", "indent", "mixed", "colour"] as const) for (const reverse of [false, true]) {
            it(`refuses unprovable ${variant} boundary copying, reverse requests: ${reverse}`, async () => {
                const first = variant === "mixed"
                    ? new Paragraph({ children: [new TextRun({ text: anchor.slice(0, 10), font: "Arial", size: 22 }), new TextRun({ text: anchor.slice(10), font: "Courier New", size: 28 })] })
                    : new Paragraph(anchor);
                const next = new Paragraph({
                    ...(variant === "spacing" ? { spacing: { after: 480 } } : {}),
                    ...(variant === "indent" ? { indent: { left: 720, firstLine: 360 } } : {}),
                    children: [new TextRun({ text: "Next clause.",
                        ...(variant === "family" || variant === "mixed" ? { font: "Times New Roman" } : {}),
                        ...(variant === "size" ? { size: 36 } : {}),
                        ...(variant === "colour" ? { color: "CC0000" } : {}),
                    })],
                });
                const source = await docxOf([first, next]);
                const format: DocxEdit = { type: "format", find: anchor, context_before: "", context_after: "", font: { bold: true } };
                const insert: DocxEdit = { type: "insert_paragraph", anchor, position: "after", text: addition };
                const made = await applyDocxEdits(source, reverse ? [insert, format] : [format, insert], { author: AUTHOR });
                expect(made.errors).toEqual([expect.objectContaining({ index: reverse ? 0 : 1, reason: expect.stringContaining("formatting") })]);
                expect(made.changes.map((change) => change.op)).toEqual(["format"]);
                expect(made.changes[0].wIds.length).toBeGreaterThan(0);
                expect(made.replay).not.toBeNull();
                expect(made.replay!.steps.some((step) => step.op === "insert_paragraph")).toBe(false);
                const inspect = async (bytes: Buffer) => {
                    const xml = await bodyXml(bytes);
                    expect(xml).not.toContain(addition);
                    expect((await paragraphsXml(bytes))[0]).toContain("<w:b/>");
                };
                await inspect(made.bytes);
                await expect(replayDigest(source, made.replay!, inspect)).resolves.toBe(made.replay!.textDigest);
            });
        }
        it.each([false, true])("preserves matching inherited looks, reverse requests: %s", async (reverse) => {
            const source = await docxOf([new Paragraph(anchor), new Paragraph("Next clause.")]);
            const format: DocxEdit = { type: "format", find: anchor, context_before: "", context_after: "", font: { bold: true } };
            const insert: DocxEdit = { type: "insert_paragraph", anchor, position: "after", text: addition };
            const made = await applyDocxEdits(source, reverse ? [insert, format] : [format, insert], { author: AUTHOR });
            expect(made.errors).toEqual([]);
            expect(made.changes).toHaveLength(2);
            const inspect = async (bytes: Buffer) => {
                const xml = (await paragraphsXml(bytes)).find((p) => p.includes(addition))!;
                expect(xml).toContain("<w:b/>");
                expect(xml).not.toMatch(/w:rFonts|w:sz|w:spacing|w:ind\b/);
            };
            await inspect(made.bytes);
            await expect(replayDigest(source, made.replay!, inspect)).resolves.toBe(made.replay!.textDigest);
        });
        for (const partial of [false, true]) for (const reverse of [false, true]) {
            it(`refuses same-call copy-neighbour formatting, partial: ${partial}, reverse: ${reverse}`, async () => {
                const source = await docxOf([new Paragraph(anchor), new Paragraph("Next clause.")]);
                const formats: DocxEdit[] = [
                    { type: "format", find: anchor, context_before: "", context_after: "", font: { bold: true } },
                    { type: "format", find: partial ? "Next" : "Next clause.", context_before: "", context_after: "", font: { family: "Times New Roman", size: 36 } },
                ];
                const insert: DocxEdit = { type: "insert_paragraph", anchor, position: "after", text: addition };
                const made = await applyDocxEdits(source, reverse ? [insert, ...formats] : [...formats, insert], { author: AUTHOR });
                expect(made.errors).toEqual([expect.objectContaining({ index: reverse ? 0 : 2, reason: expect.stringContaining("formatting") })]);
                expect(made.changes.map((c) => c.op)).toEqual(["format", "format"]);
                expect(made.changes.every((c) => c.wIds.length > 0)).toBe(true);
                expect(made.replay).not.toBeNull();
                expect(made.replay!.steps.some((s) => s.op === "insert_paragraph")).toBe(false);
                const inspect = async (bytes: Buffer) => {
                    const xml = await paragraphsXml(bytes);
                    expect(xml.join("")).not.toContain(addition);
                    expect(xml[0]).toContain("<w:b/>");
                    expect(xml[0]).not.toMatch(/w:rFonts|w:sz/);
                    expect(xml[1]).toContain("Times New Roman");
                    expect(xml[1]).toContain('w:val="72"');
                };
                await inspect(made.bytes);
                await expect(replayDigest(source, made.replay!, inspect)).resolves.toBe(made.replay!.textDigest);
            });
        }
        it.each([false, true])("allows equivalent whole-neighbour formatting, reverse: %s", async (reverse) => {
            const source = await docxOf([new Paragraph(anchor), new Paragraph("Next clause.")]);
            const formats: DocxEdit[] = [anchor, "Next clause."].map((find) => ({ type: "format", find, context_before: "", context_after: "", font: { bold: true } }));
            const insert: DocxEdit = { type: "insert_paragraph", anchor, position: "after", text: addition };
            const made = await applyDocxEdits(source, reverse ? [insert, ...formats] : [...formats, insert], { author: AUTHOR });
            expect(made.errors).toEqual([]);
            expect(made.changes).toHaveLength(3);
            const inspect = async (bytes: Buffer) => {
                const xml = (await paragraphsXml(bytes)).find((p) => p.includes(addition))!;
                expect(xml).toContain("<w:b/>");
                expect(xml).not.toMatch(/w:rFonts|w:sz/);
            };
            await inspect(made.bytes);
            expect(made.replay).not.toBeNull();
            await expect(replayDigest(source, made.replay!, inspect)).resolves.toBe(made.replay!.textDigest);
        });
        it("refuses a look made mixed by a partial end-format edit", async () => {
            const source = await docxOf([clause(anchor), clause("Next clause.")]);
            const made = await applyDocxEdits(source, [
                { type: "format", find: "goods.", context_before: "", context_after: "", font: { family: "Courier New" } },
                { type: "insert_paragraph", anchor, position: "after", text: addition },
            ], { author: AUTHOR });
            expect(made.errors).toEqual([expect.objectContaining({ index: 1, reason: expect.stringContaining("formatting") })]);
            expect(made.changes.map((change) => change.op)).toEqual(["format"]);
            expect(await bodyXml(made.bytes)).not.toContain(addition);
            expect(made.replay!.steps.some((step) => step.op === "insert_paragraph")).toBe(false);
            await expect(replayDigest(source, made.replay!, async (bytes) => {
                expect(await bodyXml(bytes)).not.toContain(addition);
                expect(await bodyXml(bytes)).toContain("Courier New");
            })).resolves.toBe(made.replay!.textDigest);
        });
        it("keeps ordinary standalone insertion faithful beside heterogeneous neighbours", async () => {
            const source = await docxOf([new Paragraph(anchor), new Paragraph({ spacing: { after: 480 }, children: [new TextRun({ text: "Next clause.", font: "Times New Roman", size: 36 })] })]);
            const made = await applyDocxEdits(source, [{ type: "insert_paragraph", anchor, position: "after", text: addition }], { author: AUTHOR });
            expect(made.errors).toEqual([]);
            const inspect = async (bytes: Buffer) => {
                const xml = (await paragraphsXml(bytes)).find((p) => p.includes(addition))!;
                expect(xml).not.toMatch(/w:rFonts|w:sz|w:spacing/);
            };
            await inspect(made.bytes);
            await expect(replayDigest(source, made.replay!, inspect)).resolves.toBe(made.replay!.textDigest);
        });
        it("retains explicit format_like semantics with heterogeneous neighbours", async () => {
            const source = await docxOf([new Paragraph(anchor), new Paragraph({ spacing: { after: 480 }, children: [new TextRun({ text: "Next clause.", font: "Times New Roman", size: 36 })] })]);
            const made = await applyDocxEdits(source, [
                { type: "format", find: anchor, context_before: "", context_after: "", font: { bold: true } },
                { type: "insert_paragraph", anchor, position: "after", text: addition, format_like: "Next clause." },
            ], { author: AUTHOR });
            expect(made.errors).toEqual([]);
            const inspect = async (bytes: Buffer) => {
                const xml = (await paragraphsXml(bytes)).find((p) => p.includes(addition))!;
                expect(xml).toContain("Times New Roman");
                expect(xml).toContain('w:val="36"');
                expect(xml).toContain('w:after="480"');
            };
            await inspect(made.bytes);
            await expect(replayDigest(source, made.replay!, inspect)).resolves.toBe(made.replay!.textDigest);
        });
        it.each([false, true])("keeps a table insertion inside its container (cell edge: %s)", async (edge) => {
            const children = edge ? [clause(anchor)] : [clause(anchor), clause("Next inside this cell.")];
            const source = await Packer.toBuffer(new Document({ sections: [{ children: [
                new Table({ rows: [new TableRow({ children: [new TableCell({ children }), new TableCell({ children: [new Paragraph("Other cell.")] })] })] }),
                new Paragraph("Outside the table."),
            ] }] }));
            const made = await applyDocxEdits(source, [
                { type: "format", find: anchor, context_before: "", context_after: "", font: { bold: true } },
                { type: "insert_paragraph", anchor, position: "after", text: addition },
            ], { author: AUTHOR });
            if (edge) {
                expect(made.errors.some((error) => error.index === 1)).toBe(true);
                expect(await extractDocxBodyText(made.bytes)).not.toContain(addition);
                expect(made.replay?.steps.some((step) => step.op === "insert_paragraph")).not.toBe(true);
            } else {
                expect(made.errors).toEqual([]);
                expect(made.changes).toHaveLength(2);
                const zip = await JSZip.loadAsync(made.bytes);
                const cells = (await zip.file("word/document.xml")!.async("string")).split(/<w:tc[ >]/);
                expect(cells.find((cell) => cell.includes(anchor))).toContain(addition);
                const rejected = await resolveDocxRevisions(made.bytes, [made.changes[0].insId!], "reject");
                expect(rejected.found).toBe(true);
                expect(await extractDocxBodyText(rejected.bytes)).toContain(addition);
            }
            if (made.replay) await expect(replayDigest(source, made.replay)).resolves.toBe(made.replay.textDigest);
        });
        it("refuses an unsafe insertion after the last edited paragraph without ghost content", async () => {
            const source = await agreement();
            const last = "Governing law is England.";
            const result = await applyDocxEdits(source, [
                { type: "format", find: last, context_before: "", context_after: "", font: { bold: true } },
                { type: "insert_paragraph", anchor: last, position: "after", text: addition },
            ], { author: AUTHOR });
            expect(result.changes).toHaveLength(1);
            expect(result.errors).toEqual([expect.objectContaining({ index: 1, reason: expect.stringContaining("touches") })]);
            expect(await extractDocxBodyText(result.bytes)).not.toContain(addition);
            expect(result.replay?.steps.some((step) => step.op === "insert_paragraph")).toBe(false);
            await expect(replayDigest(source, result.replay!)).resolves.toBe(result.replay!.textDigest);
        });
    });
    it("does not publish a change whose formatting produced no revision identity", async () => {
        const source = await agreement();
        const result = await applyDocxEdits(source, [
            { type: "format", find: "The Supplier shall deliver the goods.", context_before: "", context_after: "", font: { family: "Arial" } },
            { find: "England", replace: "France", context_before: "", context_after: "" },
        ], { author: AUTHOR });
        expect(result.changes).toEqual([]);
        expect(result.bytes).toBe(source);
        expect(result.replay).toBeNull();
        expect(result.errors.map((error) => error.index)).toEqual([0, 1]);
        expect(await extractDocxBodyText(result.bytes)).toContain("Governing law is England.");
    });
    it("rejects paragraph formatting without rejecting the following inserted clause", async () => {
        const source = await agreement();
        const result = await applyDocxEdits(source, [
            { type: "format", find: "The Supplier shall deliver the goods.", context_before: "", context_after: "", font: { bold: true } },
            { type: "insert_paragraph", anchor: "The Supplier shall deliver the goods.", position: "after", text: "The Supplier shall maintain insurance." },
        ], { author: AUTHOR });
        expect(result.errors).toEqual([]);
        expect(result.changes).toHaveLength(2);
        const [format, insertion] = result.changes;
        const rejected = await resolveDocxRevisions(result.bytes, [format.insId!], "reject");
        expect(rejected.found).toBe(true);
        expect(await extractDocxBodyText(rejected.bytes)).toContain("The Supplier shall maintain insurance.");
        expect(format.wIds.length).toBeGreaterThan(0);
        expect(format.wIds.some((id) => insertion.wIds.includes(id))).toBe(false);
        await expect(replayDigest(source, result.replay!)).resolves.toBe(result.replay!.textDigest);
    });
    it("records a substitution as a tracked change with the ids the file carries", async () => {
        const source = await agreement();
        const result = await applyDocxEdits(source, [{
            find: "the goods", replace: "the services",
            context_before: "shall deliver ", context_after: ".", reason: "Scope",
        }], { author: AUTHOR });

        expect(result.errors).toEqual([]);
        expect(result.changes).toHaveLength(1);
        const [change] = result.changes;
        expect(change).toMatchObject({ op: "replace", deletedText: "good", insertedText: "service", reason: "Scope" });
        expect(change.delId).toBeTruthy();
        expect(change.insId).toBeTruthy();
        expect(change.wIds).toEqual(expect.arrayContaining([change.delId, change.insId]));

        const xml = await bodyXml(result.bytes);
        expect(xml).toContain(`<w:del w:author="${AUTHOR}"`);
        expect(xml).toMatch(new RegExp(`<w:del [^>]*w:id="${change.delId}"`));
        expect(xml).toMatch(new RegExp(`<w:ins [^>]*w:id="${change.insId}"`));
        await expect(extractDocxBodyText(result.bytes)).resolves.toContain("shall deliver the services.");
    });

    it("applies several substitutions to one paragraph and refuses ones that touch", async () => {
        const source = await agreement();
        const result = await applyDocxEdits(source, [
            { find: "Supplier", replace: "Vendor", context_before: "The ", context_after: " shall" },
            { find: "goods", replace: "services", context_before: "the ", context_after: "." },
            { find: "", replace: "said ", context_before: "The ", context_after: "Supplier shall" },
        ], { author: AUTHOR });

        expect(result.changes.map((change) => change.index)).toEqual([0, 1]);
        expect(result.errors).toEqual([{ index: 2, reason: expect.stringContaining("Overlaps or touches") }]);
        await expect(extractDocxBodyText(result.bytes)).resolves.toContain("The Vendor shall deliver the services.");
        // Separate decisions: the two changes share no revision id.
        const [first, second] = result.changes;
        expect(first.wIds.some((id) => second.wIds.includes(id))).toBe(false);
    });

    it("inserts a paragraph into the list of the paragraph it is placed beside", async () => {
        const source = await agreement();
        const result = await applyDocxEdits(source, [{
            type: "insert_paragraph", anchor: "Definitions apply to this agreement.",
            position: "after", text: "Each party keeps the other's information confidential.",
        }], { author: AUTHOR });

        expect(result.errors).toEqual([]);
        const [change] = result.changes;
        expect(change).toMatchObject({
            op: "insert_paragraph", deletedText: "",
            insertedText: "Each party keeps the other's information confidential.",
        });
        // The words and the paragraph mark are both revisions of this change.
        expect(change.wIds.length).toBeGreaterThanOrEqual(2);

        const paragraphs = await paragraphsXml(result.bytes);
        expect(paragraphs).toHaveLength(7);
        const inserted = paragraphs.find((xml) => xml.includes("information confidential"))!;
        // Same numbering instance and level as its anchor, so Word and the
        // editor renumber everything after it.
        const anchor = paragraphs.find((xml) => xml.includes("Definitions apply"))!;
        const numbering = /<w:numPr>.*?<\/w:numPr>/.exec(anchor)![0];
        expect(inserted).toContain(numbering);
        expect(inserted).toContain(`<w:ins w:author="${AUTHOR}"`);
    });

    describe("a clause with a heading and body text", () => {
        // The shape generate_docx gives a contract: numbered headings, each
        // followed by unnumbered body text in another style.
        const heading = (text: string) =>
            new Paragraph({
                heading: HeadingLevel.HEADING_1,
                numbering: { reference: "clauses", level: 0 },
                children: [new TextRun({ text, bold: true, size: 26 })],
            });
        const body = (text: string) =>
            new Paragraph({
                spacing: { after: 160 },
                alignment: AlignmentType.JUSTIFIED,
                children: [new TextRun({ text, size: 22 })],
            });
        const contract = () =>
            docxOf([
                heading("Services"), body("The Supplier provides the services."),
                heading("Fees"), body("The Customer pays the fees."),
                heading("Governing Law"), body("English law governs."),
            ]);
        const newClause = [
            { type: "insert_paragraph", anchor: "Governing Law", position: "before", text: "Confidentiality" },
            {
                type: "insert_paragraph", anchor: "Governing Law", position: "before",
                text: "Each party keeps the other's information confidential.",
                format_like: "The Customer pays the fees.",
            },
        ] as const;

        it("gives each new paragraph the look it was asked to have, in the order written", async () => {
            const source = await contract();
            const result = await applyDocxEdits(source, [...newClause], { author: AUTHOR });

            expect(result.errors).toEqual([]);
            const paragraphs = await paragraphsXml(result.bytes);
            const at = (text: string) => paragraphs.findIndex((xml) => xml.includes(text));
            expect([at("The Customer pays"), at("Confidentiality"), at("Each party keeps"), at("Governing Law")])
                .toEqual([3, 4, 5, 6]);

            // The heading is a copy of the heading it sits before: numbered with the others.
            const newHeading = paragraphs[4];
            expect(newHeading).toContain('<w:pStyle w:val="Heading1"/>');
            expect(newHeading).toMatch(/<w:numId w:val="[1-9]\d*"\/>/);
            // The body matches the body it was told to look like: that
            // paragraph's style, spacing, alignment and font, and no number.
            const newBody = paragraphs[5];
            expect(newBody).not.toContain("Heading1");
            expect(newBody).not.toMatch(/<w:numId w:val="[1-9]\d*"\/>/);
            expect(newBody).toContain('<w:spacing w:after="160"/>');
            expect(newBody).toContain('<w:jc w:val="both"/>');
            expect(newBody).toContain('<w:sz w:val="22"/>');
            expect(newBody).not.toMatch(/<w:b\/>/);
        });

        it("is one change, holding every revision id of the heading and the body", async () => {
            const source = await contract();
            const result = await applyDocxEdits(source, [...newClause], { author: AUTHOR });

            // The engine tracks paragraphs inserted one after another as one
            // insertion: a decision on either takes both, so there is one card.
            expect(result.changes).toEqual([expect.objectContaining({
                index: 0, op: "insert_paragraph",
                insertedText: "Confidentiality\nEach party keeps the other's information confidential.",
            })]);
            const [change] = result.changes;
            const written = [...(await bodyXml(result.bytes)).matchAll(/<w:ins [^>]*w:id="(\d+)"/g)].map((match) => match[1]);
            expect(written.length).toBeGreaterThanOrEqual(3);
            expect([...change.wIds].sort()).toEqual([...new Set(written)].sort());
            expect(change.wIds).toContain(change.insId);
        });

        it("records the restyling as part of the insertion, not as further changes", async () => {
            const source = await contract();
            const result = await applyDocxEdits(source, [...newClause], { author: AUTHOR });

            const xml = await bodyXml(result.bytes);
            expect(xml).not.toContain("w:pPrChange");
            expect(xml).not.toContain("w:rPrChange");
            // Rejecting the card leaves the contract exactly as it read.
            const rejected = await resolveDocxRevisions(result.bytes, result.changes[0].wIds, "reject");
            await expect(extractDocxBodyText(rejected.bytes)).resolves.toBe(await extractDocxBodyText(source));
            expect(await paragraphsXml(rejected.bytes)).toHaveLength(6);
        });

        it("logs the restyling so an open editor makes the same paragraph", async () => {
            const source = await contract();
            const result = await applyDocxEdits(source, [...newClause], { author: AUTHOR });

            expect(result.replay!.steps.map((step) => step.op)).toEqual([
                "insert_paragraph", "insert_paragraph", "paragraph_format", "list", "format",
            ]);
            await expect(replayDigest(source, result.replay!)).resolves.toBe(result.replay!.textDigest);
        });

        it("places a paragraph that must look like another one even after the last paragraph", async () => {
            const source = await contract();
            const result = await applyDocxEdits(source, [{
                type: "insert_paragraph", anchor: "English law governs.", position: "after",
                text: "Notices", format_like: "Governing Law",
            }], { author: AUTHOR });

            expect(result.errors).toEqual([]);
            const paragraphs = await paragraphsXml(result.bytes);
            expect(paragraphs).toHaveLength(7);
            expect(paragraphs[6]).toContain("Notices");
            expect(paragraphs[6]).toContain('<w:pStyle w:val="Heading1"/>');
            expect(result.changes[0].wIds.length).toBeGreaterThan(0);
        });

        it("reports a format_like it cannot find and ignores one that names the anchor", async () => {
            const source = await contract();
            const result = await applyDocxEdits(source, [
                { type: "insert_paragraph", anchor: "Fees", position: "after", text: "Body.", format_like: "no such paragraph" },
                { type: "insert_paragraph", anchor: "English law governs.", position: "before", text: "Also English.", format_like: "English law governs." },
            ], { author: AUTHOR });

            expect(result.errors).toEqual([{ index: 0, reason: expect.stringContaining("format_like") }]);
            expect(result.changes.map((change) => change.index)).toEqual([1]);
            expect(result.replay!.steps.map((step) => step.op)).toEqual(["insert_paragraph"]);
        });
    });

    it("keeps the order of several paragraphs placed after one anchor", async () => {
        const source = await agreement();
        const result = await applyDocxEdits(source, [
            { type: "insert_paragraph", anchor: "Governing law is England.", position: "after", text: "First new clause." },
            { type: "insert_paragraph", anchor: "Governing law is England.", position: "after", text: "Second new clause." },
        ], { author: AUTHOR });

        expect(result.errors).toEqual([]);
        const text = await extractDocxBodyText(result.bytes);
        expect(text.indexOf("First new clause.")).toBeGreaterThan(text.indexOf("Governing law"));
        expect(text.indexOf("Second new clause.")).toBeGreaterThan(text.indexOf("First new clause."));
        // One change, reading in document order.
        expect(result.changes.map((change) => change.insertedText)).toEqual(["First new clause.\nSecond new clause."]);
        expect(result.changes[0].wIds.length).toBeGreaterThan(0);
    });

    it("keeps paragraphs inserted in different places as separate changes, each with its own ids", async () => {
        const source = await agreement();
        const result = await applyDocxEdits(source, [
            { type: "insert_paragraph", anchor: "Governing law is England.", position: "after", text: "Last new clause." },
            { type: "insert_paragraph", anchor: "Definitions apply to this agreement.", position: "before", text: "First new clause." },
        ], { author: AUTHOR });

        expect(result.errors).toEqual([]);
        expect(result.changes.map((change) => change.insertedText)).toEqual(["Last new clause.", "First new clause."]);
        const [last, first] = result.changes;
        expect(last.wIds.length).toBeGreaterThan(0);
        expect(first.wIds.length).toBeGreaterThan(0);
        expect(last.wIds.some((id) => first.wIds.includes(id))).toBe(false);
        // Rejecting one leaves the other in the document.
        const rejected = await resolveDocxRevisions(result.bytes, first.wIds, "reject");
        const text = await extractDocxBodyText(rejected.bytes);
        expect(text).toContain("Last new clause.");
        expect(text).not.toContain("First new clause.");
    });

    it("deletes a whole paragraph, mark included", async () => {
        const source = await agreement();
        const result = await applyDocxEdits(source, [{
            type: "delete_paragraph", anchor: "The Buyer shall pay the fee.",
        }], { author: AUTHOR });

        expect(result.errors).toEqual([]);
        const [change] = result.changes;
        expect(change).toMatchObject({ op: "delete_paragraph", deletedText: "The Buyer shall pay the fee.", insertedText: "" });
        const paragraph = (await paragraphsXml(result.bytes)).find((xml) => xml.includes("The Buyer"))!;
        // A deleted paragraph mark, not just struck words: accepting it
        // removes the list item instead of leaving an empty numbered line.
        expect(paragraph).toMatch(/<w:pPr>.*<w:rPr><w:del [^>]*\/><\/w:rPr><\/w:pPr>/);
        expect(paragraph).toContain("<w:delText");

        const accepted = await resolveDocxRevisions(result.bytes, change.wIds, "accept");
        expect(accepted.found).toBe(true);
        expect(await paragraphsXml(accepted.bytes)).toHaveLength(5);
        await expect(extractDocxBodyText(accepted.bytes)).resolves.not.toContain("The Buyer");
    });

    it("deletes consecutive paragraphs as one decision", async () => {
        const source = await agreement();
        const result = await applyDocxEdits(source, [
            { type: "delete_paragraph", anchor: "The Buyer shall pay the fee." },
            { type: "delete_paragraph", anchor: "The Supplier shall deliver the goods." },
            { type: "delete_paragraph", anchor: "Delivery is to the premises." },
        ], { author: AUTHOR });

        expect(result.errors).toEqual([]);
        // One card for the run, in document order, named by its first paragraph.
        expect(result.changes).toEqual([expect.objectContaining({
            index: 1, op: "delete_paragraph",
            deletedText: "The Supplier shall deliver the goods.\nDelivery is to the premises.\nThe Buyer shall pay the fee.",
        })]);
        expect(result.replay!.steps.map((step) => step.op)).toEqual(["delete_span"]);
        await expect(replayDigest(source, result.replay!)).resolves.toBe(result.replay!.textDigest);

        const accepted = await resolveDocxRevisions(result.bytes, result.changes[0].wIds, "accept");
        await expect(extractDocxBodyText(accepted.bytes)).resolves.toBe(
            "Services Agreement\nDefinitions apply to this agreement.\nGoverning law is England.",
        );
    });

    it("gives a whole-paragraph font change its revision id", async () => {
        const source = await agreement();
        const result = await applyDocxEdits(source, [{
            type: "format", find: "Governing law is England.", context_before: "", context_after: "",
            font: { bold: true },
        }], { author: AUTHOR });

        expect(result.errors).toEqual([]);
        expect(result.changes[0].wIds.length).toBeGreaterThan(0);
        expect(result.changes[0].insId).toBe(result.changes[0].wIds[0]);
        const rejected = await resolveDocxRevisions(result.bytes, result.changes[0].wIds, "reject");
        expect(rejected.found).toBe(true);
        expect(await bodyXml(rejected.bytes)).not.toContain("<w:b/>");
    });

    it("says why a change beside a pending one cannot be made", async () => {
        const source = await agreement();
        const result = await applyDocxEdits(source, [
            // Restyles the next paragraph from its first character.
            { type: "format", find: "Governing law is England.", context_before: "", context_after: "", font: { italic: true } },
            { type: "delete_paragraph", anchor: "The Buyer shall pay the fee." },
        ], { author: AUTHOR });

        expect(result.changes.map((change) => change.op)).toEqual(["format"]);
        expect(result.errors).toEqual([{ index: 1, reason: expect.stringContaining("touches a pending tracked change") }]);
    });

    it("strikes the words of a paragraph that has no following paragraph to take its mark", async () => {
        const source = await agreement();
        const result = await applyDocxEdits(source, [{
            type: "delete_paragraph", anchor: "Governing law is England.",
        }], { author: AUTHOR });

        expect(result.errors).toEqual([]);
        expect(result.changes[0]).toMatchObject({ op: "delete_paragraph", deletedText: "Governing law is England." });
        await expect(extractDocxBodyText(result.bytes)).resolves.not.toContain("Governing law");
    });

    it("records a font change as a tracked formatting revision", async () => {
        const source = await agreement();
        const result = await applyDocxEdits(source, [{
            type: "format", find: "Governing law", context_before: "", context_after: " is England",
            font: { family: "Times New Roman", size: 14, bold: true, italic: true, underline: true },
        }], { author: AUTHOR });

        expect(result.errors).toEqual([]);
        const [change] = result.changes;
        expect(change).toMatchObject({
            op: "format", targetText: "Governing law", deletedText: "", insertedText: "",
            font: { family: "Times New Roman", size: 14, bold: true, italic: true, underline: true },
        });
        expect(change.wIds).toHaveLength(1);
        const xml = await bodyXml(result.bytes);
        expect(xml).toMatch(new RegExp(`<w:rPrChange [^>]*w:id="${change.wIds[0]}"`));
        expect(xml).toContain('<w:sz w:val="28"/>');
        expect(xml).toContain('w:ascii="Times New Roman"');

        const rejected = await resolveDocxRevisions(result.bytes, change.wIds, "reject");
        expect(rejected.found).toBe(true);
        const restored = await bodyXml(rejected.bytes);
        expect(restored).not.toContain("w:rPrChange");
        expect(restored).not.toContain("Times New Roman");
    });

    it("locates text the accepted view shows without a tab or a link's words", async () => {
        const source = await docxOf([
            new Paragraph({ children: [
                new TextRun("( x )"),
                new TextRun({ children: [new Tab(), "Date of last signature. See "] }),
                new ExternalHyperlink({ link: "https://example.com", children: [new TextRun("our site")] }),
                new TextRun(" for the notice period of thirty days."),
            ] }),
        ]);
        // The model reads this paragraph without the tab or the link text.
        await expect(extractDocxBodyText(source)).resolves.toBe(
            "( x )Date of last signature. See  for the notice period of thirty days.",
        );
        const result = await applyDocxEdits(source, [
            { find: "thirty", replace: "sixty", context_before: "period of ", context_after: " days" },
            { find: "Date of last", replace: "Date of final", context_before: "( x )", context_after: " signature" },
        ], { author: AUTHOR });

        expect(result.errors).toEqual([]);
        expect(result.changes.map((change) => [change.deletedText, change.insertedText])).toEqual([
            ["thir", "six"],
            ["last", "final"],
        ]);
        const xml = await bodyXml(result.bytes);
        expect(xml).toContain("<w:tab/>");
        expect(xml).toContain("our site");
    });

    it("edits ordinary text that repeats the words of a link before it, not the link", async () => {
        const source = await docxOf([
            new Paragraph({ children: [
                new ExternalHyperlink({ link: "https://example.com", children: [new TextRun("Fee: $100.")] }),
                new TextRun("Fee: $100."),
            ] }),
        ]);
        // Only the ordinary run is in what the model reads.
        await expect(extractDocxBodyText(source)).resolves.toBe("Fee: $100.");
        const result = await applyDocxEdits(source, [
            { find: "$100", replace: "$200", context_before: "Fee: ", context_after: "." },
        ], { author: AUTHOR });

        expect(result.errors).toEqual([]);
        const xml = await bodyXml(result.bytes);
        const link = xml.slice(xml.indexOf("<w:hyperlink"), xml.indexOf("</w:hyperlink>"));
        expect(link).toContain("Fee: $100.");
        expect(link).not.toContain("<w:del ");
        expect(xml.slice(xml.indexOf("</w:hyperlink>"))).toContain("<w:delText>1</w:delText>");
        await expect(extractDocxBodyText(result.bytes)).resolves.toBe("Fee: $200.");
    });

    it("refuses a replacement made only of characters the file cannot carry, rather than deleting", async () => {
        const source = await agreement();
        const result = await applyDocxEdits(source, [
            { find: "fee", replace: "\u0001", context_before: "pay the ", context_after: "." },
        ], { author: AUTHOR });

        expect(result.changes).toEqual([]);
        expect(result.errors).toEqual([
            { index: 0, reason: "The text contains characters that cannot be written into the document." },
        ]);
        expect(result.bytes).toBe(source);
    });

    it("takes an anchor that repeats inside its one paragraph", async () => {
        const source = await docxOf([
            new Paragraph({ children: [new TextRun("The fees are fixed fees.")] }),
            new Paragraph({ children: [new TextRun("Payment is monthly.")] }),
            new Paragraph({ children: [new TextRun("Notices are sent by email.")] }),
        ]);
        const result = await applyDocxEdits(source, [
            { type: "insert_paragraph", anchor: "Payment", position: "after", text: "Late payment bears interest.", format_like: "fees" },
            { type: "delete_paragraph", anchor: "fees" },
        ], { author: AUTHOR });

        expect(result.errors).toEqual([]);
        expect(result.changes.map((change) => change.op)).toEqual(["insert_paragraph", "delete_paragraph"]);
        await expect(extractDocxBodyText(result.bytes)).resolves.toBe(
            "\nPayment is monthly.\nLate payment bears interest.\nNotices are sent by email.",
        );
    });

    it("accepts a pending change the new edit runs into, then records the new one", async () => {
        const source = await docxOf([
            new Paragraph({ children: [
                new TextRun("The notice period is "),
                new InsertedTextRun({ text: "sixty", id: 8, author: "Reviewer", date: "2026-09-23T00:00:00Z" }),
                new TextRun(" days."),
            ] }),
        ]);
        const result = await applyDocxEdits(source, [{
            find: "sixty", replace: "ninety", context_before: "period is ", context_after: " days",
        }], { author: AUTHOR });

        expect(result.errors).toEqual([]);
        expect(result.replay?.steps.map((step) => step.op)).toEqual(["accept", "text"]);
        const xml = await bodyXml(result.bytes);
        expect(xml).not.toContain('w:author="Reviewer"');
        await expect(extractDocxBodyText(result.bytes)).resolves.toBe("The notice period is ninety days.");
    });

    it("reports edits it cannot place without failing the others", async () => {
        const source = await agreement();
        const result = await applyDocxEdits(source, [
            { find: "no such words", replace: "x", context_before: "", context_after: "" },
            { type: "insert_paragraph", anchor: "The", position: "after", text: "Ambiguous anchor." },
            { type: "delete_paragraph", anchor: "nothing like this" },
            { type: "format", find: "Definitions", context_before: "", context_after: "", font: {} },
            { find: "premises", replace: "site", context_before: "to the ", context_after: "." },
        ], { author: AUTHOR });

        expect(result.changes.map((change) => change.index)).toEqual([4]);
        expect(result.errors.map((error) => error.index)).toEqual([0, 1, 2, 3]);
        expect(result.errors[1].reason).toContain("More than one paragraph");
        expect(result.errors[2].reason).toContain("Could not find a paragraph");
    });

    it("logs steps that reproduce the same document in another session", async () => {
        const source = await agreement();
        const result = await applyDocxEdits(source, [
            { find: "Supplier", replace: "Vendor", context_before: "The ", context_after: " shall" },
            { type: "format", find: "Services Agreement", context_before: "", context_after: "", font: { size: 20 } },
            { type: "delete_paragraph", anchor: "Delivery is to the premises." },
            { type: "insert_paragraph", anchor: "The Buyer shall pay the fee.", position: "before", text: "Risk passes on delivery." },
        ], { author: AUTHOR });

        expect(result.errors).toEqual([]);
        expect(result.replay).not.toBeNull();
        expect(result.replay!.steps.map((step) => step.op)).toEqual([
            "format", "text", "delete_paragraph", "insert_paragraph",
        ]);
        await expect(replayDigest(source, result.replay!)).resolves.toBe(result.replay!.textDigest);
    });

    it("falls back to the XML rewriter for a package the engine will not open", async () => {
        const zip = new JSZip();
        zip.file(
            "word/document.xml",
            `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>The fee is ten dollars.</w:t></w:r></w:p></w:body></w:document>`,
        );
        const source = await zip.generateAsync({ type: "nodebuffer" });
        const result = await applyDocxEdits(source, [
            { type: "delete_paragraph", anchor: "The fee" },
            { find: "ten", replace: "twelve", context_before: "is ", context_after: " dollars" },
        ], { author: AUTHOR });

        expect(result.replay).toBeNull();
        expect(result.changes).toEqual([expect.objectContaining({ index: 1, op: "replace", insertedText: "welve" })]);
        expect(result.errors).toEqual([{ index: 0, reason: expect.stringContaining("only supports text substitutions") }]);
    });
});

describe("resolveDocxRevisions", () => {
    it("rejects an inserted paragraph, leaving the list as it was", async () => {
        const source = await agreement();
        const edited = await applyDocxEdits(source, [{
            type: "insert_paragraph", anchor: "Definitions apply to this agreement.",
            position: "after", text: "A new clause.",
        }], { author: AUTHOR });
        // One id is enough: the decision carries the rest.
        const rejected = await resolveDocxRevisions(edited.bytes, [edited.changes[0].insId!], "reject");

        expect(rejected.found).toBe(true);
        await expect(extractDocxBodyText(rejected.bytes)).resolves.toBe(await extractDocxBodyText(source));
        expect(await bodyXml(rejected.bytes)).not.toContain("<w:ins ");
    });

    // The same decision on the same document gives the same file, whenever
    // it is made: an accept that was not recorded is known by its bytes.
    it("gives the same bytes whenever it is asked", async () => {
        const source = await agreement();
        const edited = await applyDocxEdits(source, [{
            find: "England", replace: "Scotland", context_before: "law is ", context_after: ".",
        }], { author: AUTHOR });
        const [change] = edited.changes;
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
            for (const mode of ["accept", "reject"] as const) {
                vi.setSystemTime(new Date("2026-03-01T09:00:00Z"));
                const first = await resolveDocxRevisions(edited.bytes, [change.delId!, change.insId!], mode);
                vi.setSystemTime(new Date("2026-03-02T17:30:00Z"));
                const second = await resolveDocxRevisions(edited.bytes, [change.delId!, change.insId!], mode);
                expect(first.found).toBe(true);
                expect(second.bytes.equals(first.bytes)).toBe(true);
            }
        } finally {
            vi.useRealTimers();
        }
    });

    it("resolves both halves of a substitution", async () => {
        const source = await agreement();
        const edited = await applyDocxEdits(source, [{
            find: "England", replace: "Scotland", context_before: "law is ", context_after: ".",
        }], { author: AUTHOR });
        const [change] = edited.changes;
        const accepted = await resolveDocxRevisions(edited.bytes, [change.delId!, change.insId!], "accept");

        expect(accepted.found).toBe(true);
        const xml = await bodyXml(accepted.bytes);
        expect(xml).not.toContain("<w:del ");
        expect(xml).not.toContain("<w:ins ");
        await expect(extractDocxBodyText(accepted.bytes)).resolves.toContain("Governing law is Scotland.");
    });

    it("reports ids the document no longer holds", async () => {
        const source = await agreement();
        const resolved = await resolveDocxRevisions(source, ["999"], "accept");
        expect(resolved.found).toBe(false);
    });
});

/**
 * One recorded edit, shared with the web editor's replay test
 * (frontend/src/app/components/shared/views/docxReplay.test.ts): this side
 * proves the engine still logs exactly these steps for these edits, that side
 * that running them in an editor session reproduces the document. Regenerate
 * with UPDATE_DOCX_REPLAY_FIXTURE=1 when the log is meant to change.
 */
describe("the shared replay fixture", () => {
    const file = path.resolve(__dirname, "../../../../packages/contracts/fixtures/doc-edit-replay.json");
    const edits: DocxEdit[] = [
        { find: "Supplier", replace: "Vendor", context_before: "The ", context_after: " shall" },
        { find: "goods", replace: "services", context_before: "the ", context_after: "." },
        {
            type: "format", find: "law is England", context_before: "Governing ", context_after: ".",
            font: { family: "Times New Roman", size: 16, bold: true },
        },
        { type: "delete_paragraph", anchor: "The Buyer shall pay the fee." },
        {
            type: "insert_paragraph", anchor: "Definitions apply to this agreement.", position: "after",
            text: "Each party keeps the other's information confidential.",
        },
    ];

    it("is what the engine logs for its edits", async () => {
        if (process.env.UPDATE_DOCX_REPLAY_FIXTURE || !existsSync(file)) {
            const source = await agreement();
            const made = await applyDocxEdits(source, edits, { author: AUTHOR });
            mkdirSync(path.dirname(file), { recursive: true });
            writeFileSync(file, `${JSON.stringify({
                source: source.toString("base64"),
                author: made.replay!.author,
                text_digest: made.replay!.textDigest,
                steps: made.replay!.steps,
                revision_ids: made.changes.flatMap((change) => change.wIds),
            }, null, 2)}\n`);
        }
        const fixture = JSON.parse(readFileSync(file, "utf8")) as {
            source: string; author: string; text_digest: string; steps: unknown[]; revision_ids: string[];
        };
        const result = await applyDocxEdits(Buffer.from(fixture.source, "base64"), edits, { author: fixture.author });

        expect(result.errors).toEqual([]);
        expect(result.replay).toEqual({ author: fixture.author, textDigest: fixture.text_digest, steps: fixture.steps });
        expect(result.changes.flatMap((change) => change.wIds)).toEqual(fixture.revision_ids);
    });
});

describe("the editor engine's version", () => {
    it("is pinned to the same exact release here and in the web app", () => {
        // An open editor replays the steps this side logs; that only holds
        // while both run the same engine.
        const version = (file: string) =>
            (JSON.parse(readFileSync(path.resolve(__dirname, "../../../..", file), "utf8")) as {
                dependencies: Record<string, string>;
            }).dependencies["@docx-editor.dev/core"];
        const backend = version("backend/package.json");

        expect(backend).toMatch(/^\d+\.\d+\.\d+$/);
        expect(version("frontend/package.json")).toBe(backend);
    });
});
