import { describe, it, expect, vi, beforeEach } from "vitest";

const queryTabularAllColumns = vi.fn();
vi.mock("../tabular.extract", () => ({
    queryTabularAllColumns: (...a: unknown[]) => queryTabularAllColumns(...a),
}));

const loadRowDocumentText = vi.fn();
vi.mock("../tabular.rows", () => ({
    loadRowDocumentText: (...a: unknown[]) => loadRowDocumentText(...a),
}));

import { tableDb } from "../../../__tests__/helpers/tableDb";
import { ExtractionParseError } from "../../../lib/extraction/failure";
import { ExtractionBusyError, ExtractionLimitError } from "../../../lib/extraction/limits";
import { streamTabularGenerateSync } from "../tabular.generateStream";
import { extractRowColumns } from "../tabular.extractRow";
import type { ReviewRow } from "../tabular.rows";

type Call = {
    table: string;
    op: string;
    payload?: Record<string, unknown>;
    filters: Record<string, unknown>;
};
function makeDb() {
    const calls: Call[] = [];
    function from(table: string) {
        const state: Call = { table, op: "select", filters: {} };
        const b: Record<string, unknown> = {
            update(payload: Record<string, unknown>) {
                state.op = "update";
                state.payload = payload;
                return b;
            },
            insert(payload: Record<string, unknown>) {
                calls.push({ table, op: "insert", payload, filters: {} });
                return Promise.resolve({ data: null, error: null });
            },
            eq(col: string, val: unknown) {
                state.filters[col] = val;
                return b;
            },
            in(col: string, vals: unknown[]) {
                state.filters[col] = vals;
                return b;
            },
            select() {
                return b;
            },
            then(onF: (v: unknown) => unknown) {
                calls.push({ ...state, filters: { ...state.filters } });
                return Promise.resolve({ data: [{ id: "cell-id" }], error: null }).then(onF);
            },
        };
        return b;
    }
    return { calls, from };
}

const COLUMNS = [
    { index: 0, name: "A", prompt: "a" },
    { index: 1, name: "B", prompt: "b" },
];
const ROW: ReviewRow = {
    id: "row-1",
    review_id: "rev-1",
    label: "Contract.pdf",
    row_type: "document",
    folder_id: null,
    library_folder_id: null,
    document_id: "doc-1",
    sort_index: 0,
    source_document_ids: ["doc-1"],
};
const RESULT = (i: number) => ({ summary: `c${i}`, flag: "green" as const, reasoning: "" });

function sinkSpy() {
    return {
        generating: vi.fn(),
        done: vi.fn(),
    };
}

beforeEach(() => {
    loadRowDocumentText.mockReset();
    loadRowDocumentText.mockResolvedValue("## Source document: Contract.pdf\ntext");
    queryTabularAllColumns.mockReset();
});

describe("extractRowColumns", () => {
    it.each([new ExtractionLimitError("too large"), new ExtractionBusyError(), new ExtractionParseError("extraction.parse_failed", "unreadable docx")])(
        "contains %s to its row and continues the run without querying empty text",
        async (error) => {
            loadRowDocumentText.mockRejectedValueOnce(error);
            queryTabularAllColumns.mockImplementation(async (_m, _f, _t, cols, onResult) => {
                for (const col of cols) await onResult(col.index, RESULT(col.index));
            });
            const db = makeDb();
            const frames: Array<{ row_id: string; status: string }> = [];
            const onError = vi.fn();
            const complete = await streamTabularGenerateSync({
                db: db as never, reviewId: "rev-1", columns: COLUMNS,
                rows: Array.from({ length: 5 }, (_, index) => ({ ...ROW, id: `row-${index}` })),
                cellMap: new Map(), model: "m", apiKeys: {}, usage: { userId: "user-1", orgId: null, surface: "tabular_extract" }, generationId: "gen-1",
                abortSignal: new AbortController().signal, onError,
                write: (line) => { frames.push(JSON.parse(line.slice(6))); return true; },
            });
            expect(complete).toBe(true);
            expect(onError).toHaveBeenCalledWith(error);
            expect(queryTabularAllColumns).toHaveBeenCalledTimes(4);
            expect(frames.filter((frame) => frame.status === "done")).toHaveLength(8);
            expect(frames.filter((frame) => frame.row_id === "row-0")).toEqual([
                expect.objectContaining({ status: "error" }), expect.objectContaining({ status: "error" }),
            ]);
            const failed = db.calls.filter((call) => call.payload?.status === "error");
            expect(failed).toHaveLength(2);
            expect(failed.every((call) => call.filters.generation_id === "gen-1")).toBe(true);
        },
    );

    it("passes reporting ownership to the query for queue work", async () => {
        const cause = new Error("provider unavailable");
        queryTabularAllColumns.mockRejectedValue(cause);
        const result = await extractRowColumns({ db: makeDb() as never, reviewId: "rev-1", row: ROW, columns: COLUMNS, existingByColumn: new Map(), model: "m", apiKeys: {}, usage: { userId: "user-1", orgId: null, surface: "tabular_extract" }, sink: sinkSpy(), reportFailure: false });
        expect(queryTabularAllColumns.mock.calls[0]?.[5]).toEqual({ userId: "user-1", orgId: null, surface: "tabular_extract" });
        expect(queryTabularAllColumns.mock.calls[0]?.[9]).toBe(false);
        expect(result.error).toBe(cause);
        expect(result.missing.length).toBeGreaterThan(0);
    });

    it("processes all columns, persists done, and reports none missing", async () => {
        queryTabularAllColumns.mockImplementation(
            async (_m, _f, _t, cols, onResult) => {
                for (const c of cols) await onResult(c.index, RESULT(c.index));
            },
        );
        const db = makeDb();
        const sink = sinkSpy();

        const out = await extractRowColumns({
            db: db as never,
            reviewId: "rev-1",
            row: ROW,
            columns: COLUMNS,
            existingByColumn: new Map(), // no cells yet
            model: "m",
            apiKeys: {}, usage: { userId: "user-1", orgId: null, surface: "tabular_extract" },
            sink,
        });

        expect(out.processed).toHaveLength(2);
        expect([...out.received].sort()).toEqual([0, 1]);
        expect(out.missing).toEqual([]);
        // new cells are inserted together, with the row identity attached
        const inserts = db.calls.filter((c) => c.op === "insert");
        expect(inserts).toHaveLength(1);
        expect((inserts[0].payload as unknown as unknown[])).toHaveLength(2);
        expect((inserts[0].payload as unknown as unknown[])[0]).toMatchObject({
            review_id: "rev-1",
            row_id: "row-1",
            document_id: "doc-1",
        });
        expect(sink.generating).toHaveBeenCalledTimes(2);
        expect(sink.generating).toHaveBeenCalledWith("row-1", 0);
        expect(sink.done).toHaveBeenCalledTimes(2);
        // the LLM is prompted with the row's label and combined source text
        expect(queryTabularAllColumns.mock.calls[0][1]).toBe("Contract.pdf");
        expect(loadRowDocumentText).toHaveBeenCalledTimes(1);
    });

    it("skips columns already done with content (no LLM call, no text load)", async () => {
        const db = makeDb();
        const sink = sinkSpy();

        const out = await extractRowColumns({
            db: db as never,
            reviewId: "rev-1",
            row: ROW,
            columns: COLUMNS,
            existingByColumn: new Map([
                [0, { id: "c0", status: "done", content: "{}" }],
                [1, { id: "c1", status: "done", content: "{}" }],
            ]),
            model: "m",
            apiKeys: {}, usage: { userId: "user-1", orgId: null, surface: "tabular_extract" },
            sink,
        });

        expect(out.processed).toHaveLength(0);
        expect(queryTabularAllColumns).not.toHaveBeenCalled();
        expect(loadRowDocumentText).not.toHaveBeenCalled();
        expect(sink.generating).not.toHaveBeenCalled();
    });

    it("reports columns the model omitted as missing without throwing", async () => {
        queryTabularAllColumns.mockImplementation(
            async (_m, _f, _t, _cols, onResult) => {
                await onResult(0, RESULT(0)); // only column 0 returns
            },
        );
        const db = makeDb();
        const sink = sinkSpy();

        const out = await extractRowColumns({
            db: db as never,
            reviewId: "rev-1",
            row: ROW,
            columns: COLUMNS,
            existingByColumn: new Map([
                [0, { id: "c0", status: "pending", content: null }],
                [1, { id: "c1", status: "pending", content: null }],
            ]),
            model: "m",
            apiKeys: {}, usage: { userId: "user-1", orgId: null, surface: "tabular_extract" },
            sink,
        });

        expect(out.missing).toEqual([1]);
        expect(sink.done).toHaveBeenCalledTimes(1);
        // pre-existing cells → update (not insert) to mark generating
        expect(db.calls.filter((c) => c.op === "insert")).toHaveLength(0);
    });

    it("returns the stream error alongside missing columns", async () => {
        const streamError = new Error("provider rejected credential");
        queryTabularAllColumns.mockRejectedValue(streamError);
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        try {
            const out = await extractRowColumns({
                db: makeDb() as never,
                reviewId: "rev-1",
                row: ROW,
                columns: COLUMNS,
                existingByColumn: new Map(),
                model: "m",
                apiKeys: {}, usage: { userId: "user-1", orgId: null, surface: "tabular_extract" },
                sink: sinkSpy(),
            });

            expect(out.error).toBe(streamError);
            expect(out.missing).toEqual([0, 1]);
            // queryTabularAllColumns reported this failure under its kind; a
            // console.error of the raw error here would have the bridge file
            // it again, without one.
            expect(error).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalledWith(
                "[tabular/extract-row] queryTabularAllColumns error row=row-1",
                streamError,
            );
        } finally {
            error.mockRestore();
            warn.mockRestore();
        }
    });
});

describe("extractRowColumns generation isolation", () => {
    it("marks a row's cells generating in two writes, not one per column", async () => {
        const columns = Array.from({ length: 10 }, (_, index) => ({ index, name: `C${index}`, prompt: "p" }));
        let writesBeforeModel = -1;
        const db = makeDb();
        queryTabularAllColumns.mockImplementation(async () => {
            writesBeforeModel = db.calls.length;
        });
        await extractRowColumns({
            db: db as never, reviewId: "rev-1", row: ROW, columns,
            existingByColumn: new Map(columns.slice(0, 5).map((col) => [col.index, { id: `c${col.index}`, status: "pending" }])),
            model: "m", apiKeys: {}, usage: { userId: "user-1", orgId: null, surface: "tabular_extract" }, sink: sinkSpy(), generationId: "gen-1",
        });
        expect(writesBeforeModel).toBe(2);
        expect(db.calls[0].filters).toMatchObject({ id: ["c0", "c1", "c2", "c3", "c4"], generation_id: "gen-1" });
        expect((db.calls[1].payload as unknown as unknown[]).length).toBe(5);
    });

    it("stamps every write with the generation id and guards the terminal one", async () => {
        queryTabularAllColumns.mockImplementation(
            async (_m, _f, _t, cols, onResult) => {
                for (const c of cols) await onResult(c.index, RESULT(c.index));
            },
        );
        const db = makeDb();
        const sink = sinkSpy();

        await extractRowColumns({
            db: db as never,
            reviewId: "rev-1",
            row: ROW,
            columns: COLUMNS,
            existingByColumn: new Map([
                [0, { id: "c0", status: "pending", content: null }],
            ]),
            model: "m",
            apiKeys: {}, usage: { userId: "user-1", orgId: null, surface: "tabular_extract" },
            sink,
            generationId: "gen-1",
        });

        const generating = db.calls.filter(
            (c) => c.op === "update" && c.payload?.status === "generating",
        );
        expect(generating).toHaveLength(1);
        expect(generating[0].payload?.generation_id).toBe("gen-1");
        // A brand-new cell carries the stamp from birth.
        const inserts = db.calls.filter((c) => c.op === "insert");
        expect(inserts).toHaveLength(1);
        expect((inserts[0].payload as unknown as unknown[])[0]).toMatchObject({ generation_id: "gen-1" });

        const done = db.calls.filter(
            (c) => c.op === "update" && c.payload?.status === "done",
        );
        expect(done).toHaveLength(2);
        expect(
            done.every(
                (c) =>
                    c.payload?.generation_id === null &&
                    c.filters.generation_id === "gen-1",
            ),
        ).toBe(true);
    });

    it("leaves the grid untouched when aborted before the run starts", async () => {
        const db = makeDb();
        const sink = sinkSpy();
        const aborted = AbortSignal.abort();

        const out = await extractRowColumns({
            db: db as never,
            reviewId: "rev-1",
            row: ROW,
            columns: COLUMNS,
            existingByColumn: new Map(),
            model: "m",
            apiKeys: {}, usage: { userId: "user-1", orgId: null, surface: "tabular_extract" },
            sink,
            abortSignal: aborted,
        });

        expect(out.missing).toEqual([]);
        expect(out.received.size).toBe(0);
        expect(db.calls).toHaveLength(0);
        expect(loadRowDocumentText).not.toHaveBeenCalled();
        expect(queryTabularAllColumns).not.toHaveBeenCalled();
        expect(sink.generating).not.toHaveBeenCalled();
    });

    // The interleaving the generation guards exist to survive. G1's snapshot
    // said "pending"; by the time G1 gets moving, G2 has taken the lease and
    // already written the answer. G1 must not be able to touch that cell —
    // and the dangerous write is the MARK, not the terminal one: marking
    // blanks `content` AND re-stamps the cell with G1's id, which then makes
    // G1's guarded terminal write match and overwrite the fresh result.
    it("a superseded generation cannot blank or overwrite the winner's cell", async () => {
        // Stateful cells table: one cell, already finished by G2.
        const rows = [
            {
                id: "c0",
                review_id: "rev-1",
                row_id: "row-1",
                column_index: 0,
                status: "done",
                content: JSON.stringify({ summary: "G2 WINNER" }),
                generation_id: null as string | null,
            },
        ];
        const { db } = tableDb({ tabular_cells: rows });
        const sink = sinkSpy();

        queryTabularAllColumns.mockImplementation(
            async (_m, _f, _t, cols, onResult) => {
                for (const c of cols)
                    await onResult(c.index, { summary: "G1 STALE" });
            },
        );

        await extractRowColumns({
            db,
            reviewId: "rev-1",
            row: ROW,
            columns: [COLUMNS[0]],
            // G1's stale snapshot: it believes the cell is still pending.
            existingByColumn: new Map([
                [0, { id: "c0", status: "pending", content: null }],
            ]),
            model: "m",
            apiKeys: {}, usage: { userId: "user-1", orgId: null, surface: "tabular_extract" },
            sink,
            generationId: "gen-1",
        });

        expect(sink.done).not.toHaveBeenCalled();
        expect(rows[0].status).toBe("done");
        expect(rows[0].content).toBe(JSON.stringify({ summary: "G2 WINNER" }));
        expect(rows[0].generation_id).toBeNull();
    });

    it("reports a cell it could not save as missing, with the database error as the cause", async () => {
        const refused = { message: "write refused" };
        let status: unknown;
        const b: Record<string, unknown> = {
            update: (payload: { status: string }) => ((status = payload.status), b),
            eq: () => b,
            in: () => b,
            select: () => b,
            then: (onF: (v: unknown) => unknown) =>
                Promise.resolve(
                    status === "done" ? { data: null, error: refused } : { data: [], error: null },
                ).then(onF),
        };
        const sink = sinkSpy();
        queryTabularAllColumns.mockImplementation(async (_m, _f, _t, cols, onResult) => {
            for (const c of cols) await onResult(c.index, RESULT(c.index));
        });

        const result = await extractRowColumns({
            db: { from: () => b } as never,
            reviewId: "rev-1",
            row: ROW,
            columns: [COLUMNS[0]],
            existingByColumn: new Map([[0, { id: "c0", status: "pending", content: null }]]),
            model: "m",
            apiKeys: {}, usage: { userId: "user-1", orgId: null, surface: "tabular_extract" },
            sink,
            generationId: "gen-1",
        });

        expect(result.missing).toEqual([0]);
        expect(result.error).toMatchObject({ kind: "tabular.generation_failed", cause: refused });
        expect(sink.done).not.toHaveBeenCalled();
    });

    it("still reports unreturned columns when the stream is aborted mid-run", async () => {
        // The caller (the sync route) resets these to "pending" rather than
        // "error" — but it can only do that if they are reported as missing.
        const controller = new AbortController();
        queryTabularAllColumns.mockImplementation(
            async (_m, _f, _t, _cols, onResult) => {
                await onResult(0, RESULT(0));
                controller.abort();
                throw new Error("aborted");
            },
        );
        const db = makeDb();
        const sink = sinkSpy();

        const out = await extractRowColumns({
            db: db as never,
            reviewId: "rev-1",
            row: ROW,
            columns: COLUMNS,
            existingByColumn: new Map(),
            model: "m",
            apiKeys: {}, usage: { userId: "user-1", orgId: null, surface: "tabular_extract" },
            sink,
            generationId: "gen-1",
            abortSignal: controller.signal,
        });

        expect(out.missing).toEqual([1]);
    });
});
