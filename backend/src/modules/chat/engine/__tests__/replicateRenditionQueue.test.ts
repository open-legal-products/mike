import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// replicate_document is a chat-tool LibreOffice call site: when the copied
// source is a legacy Office file (.doc/.ppt) with no PDF rendition, the sync
// path converts inline on the request thread. A DOCX or PPTX is never
// converted: the browser renders it with EigenPal. These tests pin the
// ASYNC_DOCUMENT_CONVERSION contract for the legacy case:
//   - flag off → inline docxToPdf, one shared rendition uploaded per copy,
//     no queue involved (the historical behavior)
//   - flag on  → no LibreOffice in-band; copies are inserted without a
//     rendition and one conversion job per copy fills it in

const { downloadFile, uploadFile, docxToPdf, enqueueConversion } = vi.hoisted(
    () => ({
        downloadFile: vi.fn(),
        uploadFile: vi.fn(),
        docxToPdf: vi.fn(),
        enqueueConversion: vi.fn(),
    }),
);

vi.mock("../../../../lib/storage", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../../../lib/storage")>();
    return {
        ...actual,
        downloadFile: (...args: unknown[]) => downloadFile(...args),
        uploadFile: (...args: unknown[]) => uploadFile(...args),
    };
});

vi.mock("../../../../lib/convert", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../../../lib/convert")>();
    return {
        ...actual,
        docxToPdf: (...args: unknown[]) => docxToPdf(...args),
    };
});

vi.mock("../../../../lib/queue/conversionQueue", () => ({
    enqueueConversion: (...args: unknown[]) => enqueueConversion(...args),
}));

vi.mock("../../../../lib/downloadTokens", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../../../lib/downloadTokens")>();
    return {
        ...actual,
        buildDownloadUrl: (_storagePath: string, filename: string) =>
            `/download/${encodeURIComponent(filename)}`,
    };
});

import { runToolCalls } from "../tools/toolDispatcher";
import type { DocIndex, DocStore } from "../types";

// Same double as skillAssetReplication.test.ts: documents echo their
// client-generated ids; versions get deterministic new-version-N ids.
function replicationDb() {
    const versionRows: Record<string, unknown>[][] = [];
    const db = {
        rpc: vi.fn(async (name: string, args: { p_versions: Record<string, unknown>[] }) => {
            expect(name).toBe("create_document_versions");
            versionRows.push(args.p_versions);
            return { data: args.p_versions.map((row, index) => ({ ...row, id: `new-version-${index + 1}` })), error: null };
        }),
        from(table: string) {
            if (table === "documents") {
                return {
                    insert(rows: Record<string, unknown>[]) {
                        return {
                            select: async () => ({
                                data: rows.map((row) => ({ id: row.id })),
                                error: null,
                            }),
                        };
                    },
                    update: () => ({
                        eq: async () => ({ data: null, error: null }),
                    }),
                    delete: () => ({
                        in: async () => ({ data: null, error: null }),
                    }),
                };
            }
            if (table === "document_versions") {
                return {
                    insert(rows: Record<string, unknown>[]) {
                        versionRows.push(rows);
                        return {
                            select: async () => ({
                                data: rows.map((row, index) => ({
                                    id: `new-version-${index + 1}`,
                                    document_id: row.document_id,
                                })),
                                error: null,
                            }),
                        };
                    },
                };
            }
            throw new Error(`Unexpected table: ${table}`);
        },
    };
    return { db, versionRows };
}

// A legacy .doc skill asset with no rendition — the exact case that pays for
// LibreOffice inside replicate_document.
const SOURCE_LABEL = "skill-ref-skill-1-1";
function makeStore(fileType: string): DocStore {
    return new Map([
        [
            SOURCE_LABEL,
            {
                filename: `Precedent.${fileType}`,
                file_type: fileType,
                storage_path: `skill-assets/precedent.${fileType}`,
                source_kind: "skill_asset" as const,
            },
        ],
    ]);
}

async function replicate(
    db: unknown,
    index: DocIndex,
    count?: number,
    fileType = "doc",
) {
    return runToolCalls(
        [
            {
                id: "replicate-1",
                function: {
                    name: "replicate_document",
                    arguments: JSON.stringify({
                        doc_id: SOURCE_LABEL,
                        new_filename: `Client precedent.${fileType}`,
                        ...(count ? { count } : {}),
                    }),
                },
            },
        ],
        makeStore(fileType),
        "user-1",
        db as never,
        () => undefined,
        undefined,
        undefined,
        index,
    );
}

beforeEach(() => {
    vi.clearAllMocks();
    downloadFile.mockResolvedValue(new TextEncoder().encode("docx").buffer);
    uploadFile.mockResolvedValue(undefined);
    docxToPdf.mockResolvedValue(Buffer.from("pdf-bytes"));
    enqueueConversion.mockResolvedValue({});
});

afterEach(() => {
    delete process.env.ASYNC_DOCUMENT_CONVERSION;
});

describe("replicate_document rendition path", () => {
    it("flag off: converts inline once and stores a rendition per copy", async () => {
        process.env.ASYNC_DOCUMENT_CONVERSION = "false";
        const { db, versionRows } = replicationDb();

        await replicate(db, {});

        expect(docxToPdf).toHaveBeenCalledTimes(1);
        expect(enqueueConversion).not.toHaveBeenCalled();
        expect(versionRows[0][0].pdf_storage_path).toMatch(/^converted-pdfs\//);
    });

    it("flag on: no in-band LibreOffice; one conversion job per copy", async () => {
        process.env.ASYNC_DOCUMENT_CONVERSION = "true";
        const { db, versionRows } = replicationDb();

        await replicate(db, {}, 2);

        expect(docxToPdf).not.toHaveBeenCalled();
        // Copies are inserted rendition-less; the queue fills them in.
        expect(versionRows[0].map((r) => r.pdf_storage_path)).toEqual([
            null,
            null,
        ]);
        expect(enqueueConversion).toHaveBeenCalledTimes(2);
        for (const [call, versionId] of [
            [enqueueConversion.mock.calls[0][0], "new-version-1"],
            [enqueueConversion.mock.calls[1][0], "new-version-2"],
        ] as [Record<string, unknown>, string][]) {
            expect(call).toMatchObject({
                versionId,
                userId: "user-1",
                fileType: "doc",
                // Copies are inserted "ready" and usable from raw bytes; a
                // rendition failure must never flip them to "error".
                finalizeDocumentStatus: false,
            });
            expect(call.pdfKey).toBe(
                `converted-pdfs/user-1/${call.documentId as string}.pdf`,
            );
        }
    });

    it("flag on: a failed enqueue still returns usable copies (no rendition)", async () => {
        process.env.ASYNC_DOCUMENT_CONVERSION = "true";
        enqueueConversion.mockRejectedValue(new Error("redis down"));
        const { db } = replicationDb();
        const index: DocIndex = {};

        const result = await replicate(db, index);

        const content = JSON.parse(
            (result.toolResults[0] as { content: string }).content,
        );
        expect(content.ok).toBe(true);
        expect(content.copies).toHaveLength(1);
        expect(index["doc-0"]).toBeDefined();
    });

    it.each([
        ["docx", "false"],
        ["docx", "true"],
        ["pptx", "false"],
        ["pptx", "true"],
    ])(
        "%s source (ASYNC_DOCUMENT_CONVERSION=%s): copies carry no rendition and nothing converts",
        async (fileType, flag) => {
            process.env.ASYNC_DOCUMENT_CONVERSION = flag;
            const { db, versionRows } = replicationDb();

            await replicate(db, {}, 2, fileType);

            expect(docxToPdf).not.toHaveBeenCalled();
            expect(enqueueConversion).not.toHaveBeenCalled();
            expect(versionRows[0].map((r) => r.pdf_storage_path)).toEqual([
                null,
                null,
            ]);
        },
    );
});
