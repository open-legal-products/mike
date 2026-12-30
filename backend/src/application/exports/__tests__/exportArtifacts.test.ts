import { beforeEach, describe, expect, it, vi } from "vitest";

const { actsAsUser, enqueue, removeFile, jobsEnabled } = vi.hoisted(() => ({
    actsAsUser: { value: false },
    enqueue: vi.fn(async () => ({ id: "cleanup", deduped: false })),
    removeFile: vi.fn(async () => undefined),
    jobsEnabled: { value: true },
}));
vi.mock("../../../lib/dbq/enqueue", () => ({ enqueueDbJob: enqueue }));
vi.mock("../../../lib/dbq/runner", () => ({ dbJobsEnabled: () => jobsEnabled.value }));
vi.mock("../../../lib/storage", () => ({ deleteFile: removeFile }));
vi.mock("../../../lib/requestAccessMode", () => ({ requestsActAsUser: () => actsAsUser.value }));
import { deleteExportArtifacts, exportInWorkspace, EXPORTS_DELETED_WITH } from "../exportArtifacts";
import { exportArtifactPaths } from "../../../lib/dbq/exportJob";

type Job = { id: string; status: string; payload: Record<string, unknown>; result: unknown };

function fakeDb(jobs: Job[]) {
    const deleted: string[] = [];
    const canceled: string[] = [];
    const rpc = vi.fn(async () => ({ data: { deleted: 2, kept: 1 }, error: null }));
    const db: any = {
        rpc,
        from: (table: string) => {
            expect(table).toBe("db_jobs");
            let rows = [...jobs];
            let deleting = false;
            let updating: Record<string, unknown> | null = null;
            const builder: any = {
                select: () => builder,
                update: (values: Record<string, unknown>) => {
                    updating = values;
                    return builder;
                },
                delete: () => {
                    deleting = true;
                    return builder;
                },
                eq: (column: string, value: unknown) => {
                    if (column === "kind") rows = rows.filter(() => value === "export.build");
                    else if (column === "payload->>userId") rows = rows.filter((row) => row.payload.userId === value);
                    else rows = rows.filter((row) => (row as any)[column] === value);
                    return builder;
                },
                in: (column: string, values: unknown[]) => {
                    rows = rows.filter((row) => values.includes((row as any)[column]));
                    return builder;
                },
                gt: (_column: string, after: string) => {
                    rows = rows.filter((row) => row.id > after);
                    return builder;
                },
                order: () => builder,
                limit: (count: number) => {
                    rows = rows.sort((left, right) => left.id.localeCompare(right.id)).slice(0, count);
                    return builder;
                },
                then: (resolve: (value: unknown) => unknown) => {
                    if (updating) {
                        if ((updating.payload as Record<string, unknown>)?.canceled === true)
                            canceled.push(...rows.map((row) => row.id));
                        return Promise.resolve({ data: null, error: null }).then(resolve);
                    }
                    if (deleting) {
                        deleted.push(...rows.map((row) => row.id));
                        return Promise.resolve({ data: null, error: null }).then(resolve);
                    }
                    return Promise.resolve({ data: rows, error: null }).then(resolve);
                },
            };
            return builder;
        },
    };
    return { db, deleted, canceled, rpc };
}

const job = (id: string, type: string, status: string, extra: Record<string, unknown> = {}, result?: unknown): Job => ({
    id,
    status,
    payload: { userId: "u1", type, ...extra },
    result: result ?? (status === "done" ? { storage_path: `exports/u1/${id}-${type}.json` } : null),
});

beforeEach(() => {
    jobsEnabled.value = true;
    actsAsUser.value = false;
    enqueue.mockClear();
    removeFile.mockClear();
});

describe("exportArtifactPaths", () => {
    it("names the single artifact, or every part of an archive", () => {
        expect(exportArtifactPaths({ storage_path: "exports/u1/a.json" })).toEqual(["exports/u1/a.json"]);
        expect(
            exportArtifactPaths({
                storage_path: "exports/u1/j-part-1.zip",
                parts: [{ storage_path: "exports/u1/j-part-1.zip" }, { storage_path: "exports/u1/j-part-2.zip" }],
            }),
        ).toEqual(["exports/u1/j-part-1.zip", "exports/u1/j-part-2.zip"]);
        expect(exportArtifactPaths(null)).toEqual([]);
    });
});

describe("exportInWorkspace", () => {
    it("matches a Settings export by its workspace, an audit export by its organization, and a documents ZIP always", () => {
        expect(exportInWorkspace({ type: "account" }, null)).toBe(true);
        expect(exportInWorkspace({ type: "account", orgId: "firm" }, null)).toBe(false);
        expect(exportInWorkspace({ type: "everything-zip", orgId: "firm" }, "firm")).toBe(true);
        expect(exportInWorkspace({ type: "audit-csv", query: { orgId: "firm" } }, "firm")).toBe(true);
        expect(exportInWorkspace({ type: "audit-csv", query: {} }, "firm")).toBe(false);
        expect(exportInWorkspace({ type: "documents-zip" }, "firm")).toBe(true);
    });
});

describe("deleteExportArtifacts", () => {
    const jobs = () => [
        job("a", "account", "done"),
        job("b", "chats", "failed"),
        job("c", "everything-zip", "done", {}, {
            storage_path: "exports/u1/c-part-1.zip",
            parts: [{ storage_path: "exports/u1/c-part-1.zip" }, { storage_path: "exports/u1/c-part-2.zip" }],
        }),
        job("d", "account", "running"),
        job("p", "account", "pending"),
        job("e", "account", "done", { orgId: "firm" }),
        job("f", "skills", "done"),
        { ...job("g", "account", "done"), payload: { userId: "someone-else", type: "account" } },
    ];

    it("deletes the exports of the workspace, files first, and cancels one still building", async () => {
        const { db, deleted, canceled } = fakeDb(jobs());
        const outcome = await deleteExportArtifacts(db, "u1", null, null);

        expect(outcome).toEqual({ deleted: 6, kept: 0 });
        expect(deleted.sort()).toEqual(["a", "b", "c", "f", "p"]);
        // Its build removes its files when it sees this (jobs/exportBuild.ts).
        expect(canceled).toEqual(["d"]);
        expect(enqueue).toHaveBeenCalledWith(db, {
            kind: "storage.cleanup",
            payload: {
                keys: [
                    "exports/u1/a-account.json",
                    "exports/u1/c-part-1.zip",
                    "exports/u1/c-part-2.zip",
                    "exports/u1/f-skills.json",
                ],
            },
            maxAttempts: 8,
        });
    });

    it("takes the review exports with the chats, as they copy review chats", () => {
        expect(EXPORTS_DELETED_WITH.chats).toContain("tabular-reviews");
    });

    it("takes the memory archives with the projects, as they copy project memory", () => {
        expect(EXPORTS_DELETED_WITH.projects).toContain("memory-zip");
    });

    it("takes only the exports that copy what a feature delete removes", async () => {
        const { db, deleted } = fakeDb(jobs());
        expect(await deleteExportArtifacts(db, "u1", null, EXPORTS_DELETED_WITH.chats)).toEqual({ deleted: 5, kept: 0 });
        expect(deleted.sort()).toEqual(["a", "b", "c", "p"]);
    });

    it("deletes the files itself when there is no job worker", async () => {
        jobsEnabled.value = false;
        const { db } = fakeDb([job("a", "account", "done")]);
        await deleteExportArtifacts(db, "u1", null, null);
        expect(removeFile).toHaveBeenCalledWith("exports/u1/a-account.json");
        expect(enqueue).not.toHaveBeenCalled();
    });

    it("asks public.delete_own_exports when the request acts as the user", async () => {
        actsAsUser.value = true;
        const { db, rpc } = fakeDb([]);
        expect(await deleteExportArtifacts(db, "u1", "firm", ["skills"])).toEqual({ deleted: 2, kept: 1 });
        expect(rpc).toHaveBeenCalledWith("delete_own_exports", {
            p_actor_id: "u1",
            p_org_id: "firm",
            p_types: ["skills"],
        });
    });
});
