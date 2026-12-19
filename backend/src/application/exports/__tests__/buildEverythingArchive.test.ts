import { copyFile, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import JSZip from "jszip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../modules/tabular/tabular.service", () => ({
    loadReviewRows: async (db: any, reviewId: string) =>
        (await db.from("tabular_review_rows").select("*").eq("review_id", reviewId)).data ?? [],
    filterReadableReviewRows: async (_db: unknown, rows: unknown[]) => ({
        rows,
        readableDocumentIds: new Set<string>(),
    }),
}));
// Memory has its own suite; here it is one file.
const memory = vi.hoisted(() => ({ content: "Prefers short answers." }));
vi.mock("../../../lib/memory/archive", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../lib/memory/archive")>()),
    collectMemoryEntries: async () => [{ path: "app/memory.md", content: memory.content }],
}));
import { buildEverythingArchive, planParts, type ArchiveDeps } from "../buildEverythingArchive";
import { makeExportDb, type Row } from "./exportDb.fixture";
import { email, org, userId, workspaceTables } from "./workspaceTables.fixture";

/** The person's stored files, by key. */
function storedFiles(): Map<string, Buffer> {
    return new Map([
        ["documents/u1/library-file/v2.docx", Buffer.from("library file, version 2")],
        ["documents/u1/library-file/v1.docx", Buffer.from("library file, version 1")],
        ["documents/u1/project-document/v1.pdf", Buffer.from("project document")],
        ["documents/u1/skill-asset/v1.md", Buffer.from("skill asset")],
        ["playbooks/u1/playbook-personal/source.docx", Buffer.from("playbook guide")],
        ["playbooks/u1/playbook-personal/sources/s1.pdf", Buffer.from("reference document")],
    ]);
}

function tablesWithFiles(): Record<string, Row[]> {
    const tables = workspaceTables();
    const versions: Row[] = [
        { id: "library-file-v2", document_id: "library-file", version_number: 2, filename: "Lease.docx", storage_path: "documents/u1/library-file/v2.docx" },
        { id: "library-file-v1", document_id: "library-file", version_number: 1, filename: "Lease.docx", storage_path: "documents/u1/library-file/v1.docx" },
        { id: "project-document-v1", document_id: "project-document", version_number: 1, filename: "Brief.pdf", storage_path: "documents/u1/project-document/v1.pdf" },
        { id: "skill-asset-v1", document_id: "skill-asset", version_number: 1, filename: "Checklist.md", storage_path: "documents/u1/skill-asset/v1.md" },
        // Its file was never stored, or is gone.
        { id: "legacy-v1", document_id: "legacy-library-file", version_number: 1, filename: "Old.docx", storage_path: "documents/u1/legacy/v1.docx" },
        // A deleted version is not exported.
        { id: "library-file-v0", document_id: "library-file", version_number: 0, filename: "Lease.docx", storage_path: "documents/u1/library-file/v0.docx", deleted_at: "1" },
    ];
    tables.document_versions = versions;
    const current: Record<string, string> = {
        "library-file": "library-file-v2",
        "project-document": "project-document-v1",
        "skill-asset": "skill-asset-v1",
        "legacy-library-file": "legacy-v1",
    };
    tables.documents = tables.documents.map((document) => ({
        ...document,
        current_version_id: current[document.id as string] ?? null,
    }));
    tables.skills = tables.skills.map((skill) => ({ ...skill, name: "Clause checker" }));
    tables.projects = tables.projects.map((project) => ({ ...project, name: `Matter ${project.id}` }));
    tables.playbooks = tables.playbooks.map((playbook) =>
        playbook.id === "playbook-personal"
            ? {
                  ...playbook,
                  name: "NDA review",
                  source_filename: "NDA guide.docx",
                  source_storage_key: "playbooks/u1/playbook-personal/source.docx",
              }
            : playbook,
    );
    tables.playbook_sources = [
        {
            id: "playbook-source",
            playbook_id: "playbook-personal",
            filename: "Precedent.pdf",
            storage_key: "playbooks/u1/playbook-personal/sources/s1.pdf",
            extracted_text: "The confidential guidance",
        },
    ];
    return tables;
}

let scratch: string;
beforeEach(async () => {
    scratch = await mkdtemp(path.join(tmpdir(), "everything-test-"));
});
afterEach(async () => {
    await rm(scratch, { recursive: true, force: true });
});

function fakeStorage(files = storedFiles(), options: { failOn?: string } = {}) {
    const uploads = new Map<string, string>();
    const removed: string[] = [];
    let open = 0;
    let maxOpen = 0;
    let opened = 0;
    const deps: ArchiveDeps = {
        head: async (key) => (files.has(key) ? { size: files.get(key)!.length } : null),
        open: (key) =>
            Readable.from(
                (async function* () {
                    open += 1;
                    opened += 1;
                    maxOpen = Math.max(maxOpen, open);
                    try {
                        if (key === options.failOn) throw new Error("storage read failed");
                        const bytes = files.get(key)!;
                        // Two chunks, so a reader that buffered would hold both.
                        yield bytes.subarray(0, 4);
                        await new Promise((resolve) => setTimeout(resolve, 1));
                        yield bytes.subarray(4);
                    } finally {
                        open -= 1;
                    }
                })(),
            ),
        upload: async (key, filePath) => {
            const target = path.join(scratch, `${uploads.size}.zip`);
            await copyFile(filePath, target);
            uploads.set(key, target);
        },
        remove: async (key) => {
            removed.push(key);
        },
    };
    return { deps, uploads, removed, stats: () => ({ maxOpen, opened }) };
}

async function unzip(file: string) {
    return JSZip.loadAsync(await readFile(file));
}

describe("buildEverythingArchive", () => {
    it("puts every export, the memory and every stored file in one archive", async () => {
        const { db } = makeExportDb(tablesWithFiles());
        const storage = fakeStorage();

        const parts = await buildEverythingArchive(db, { jobId: "job-1", userId, userEmail: email, orgId: null }, storage.deps);

        expect(parts).toHaveLength(1);
        expect(parts[0].storage_path).toBe(`exports/${userId}/job-1-part-1.zip`);
        expect(parts[0].filename).toMatch(/^mike-export-everything-u1-.*\.zip$/);
        const zip = await unzip(storage.uploads.get(parts[0].storage_path)!);
        // Only the files planParts counted: no folder records beside them.
        expect(Object.values(zip.files).filter((entry) => entry.dir)).toEqual([]);
        const names = Object.keys(zip.files).filter((name) => !zip.files[name].dir).sort();
        expect(names).toEqual(
            [
                "data/account.json",
                "data/chats.json",
                "data/library.json",
                "data/playbooks.json",
                "data/projects.json",
                "data/skills.json",
                "data/tabular-reviews.json",
                "files/library/files/Earlier versions/Lease [V1].docx",
                "files/library/files/Lease.docx",
                "files/playbooks/NDA review--playbook/NDA guide.docx",
                "files/playbooks/NDA review--playbook/Reference documents/Precedent.pdf",
                "files/projects/Matter project-personal--project-/Brief.pdf",
                "files/skills/Clause checker--skill-pe/Checklist.md",
                "manifest.json",
                "memory/app/memory.md",
            ].sort(),
        );
        expect(await zip.file("files/library/files/Lease.docx")!.async("string")).toBe("library file, version 2");
        expect(await zip.file("files/library/files/Earlier versions/Lease [V1].docx")!.async("string")).toBe(
            "library file, version 1",
        );
        expect(await zip.file("memory/app/memory.md")!.async("string")).toBe("Prefers short answers.");
        const account = JSON.parse(await zip.file("data/account.json")!.async("string"));
        expect(account.workspace).toEqual({ personal: true });
        // The archive carries what the JSON exports do, and no more.
        expect(await zip.file("data/playbooks.json")!.async("string")).not.toContain("The confidential guidance");

        const manifest = JSON.parse(await zip.file("manifest.json")!.async("string"));
        expect(manifest).toMatchObject({ part: 1, parts: 1, workspace: { personal: true } });
        expect(manifest.files).toContainEqual(
            expect.objectContaining({
                path: "files/library/files/Lease.docx",
                kind: "document_version",
                size_bytes: "library file, version 2".length,
                refs: expect.objectContaining({ document_id: "library-file", version_id: "library-file-v2", current: true }),
            }),
        );
        // A file storage no longer has is listed, not fatal.
        expect(manifest.not_included).toEqual([
            expect.objectContaining({ key: "documents/u1/legacy/v1.docx", reason: "missing" }),
        ]);
    });

    it("keeps text past Latin-1 intact in the manifest and the memory", async () => {
        const tables = tablesWithFiles();
        tables.projects = tables.projects.map((project) => ({ ...project, name: "Demo – Q4 “client” work 日本" }));
        tables.document_versions = tables.document_versions.map((version) =>
            version.id === "project-document-v1" ? { ...version, filename: "Brief — draft ✓.pdf" } : version,
        );
        memory.content = "Prefers short answers — and “plain” English. 日本語のメモ 🙂";
        try {
            const { db } = makeExportDb(tables);
            const storage = fakeStorage();

            const parts = await buildEverythingArchive(db, { jobId: "job-1", userId, userEmail: email, orgId: null }, storage.deps);
            const zip = await unzip(storage.uploads.get(parts[0].storage_path)!);

            // A strict UTF-8 decode, so a byte cut down to a control
            // character fails here rather than passing as replacement text.
            const utf8 = new TextDecoder("utf-8", { fatal: true });
            const read = async (name: string) => utf8.decode(await zip.file(name)!.async("uint8array"));
            expect(await read("memory/app/memory.md")).toBe(memory.content);
            const manifestText = await read("manifest.json");
            expect(manifestText).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/);
            const manifest = JSON.parse(manifestText);
            const projectFile = "files/projects/Demo – Q4 “client” work 日本--project-/Brief — draft ✓.pdf";
            expect(zip.file(projectFile)).not.toBeNull();
            expect(manifest.files).toContainEqual(expect.objectContaining({ path: projectFile }));
            expect(manifest.memory).toEqual(["memory/app/memory.md"]);
        } finally {
            memory.content = "Prefers short answers.";
        }
    });

    it("reads one stored file at a time, only as the ZIP is written", async () => {
        const { db } = makeExportDb(tablesWithFiles());
        const storage = fakeStorage();
        await buildEverythingArchive(db, { jobId: "job-1", userId, userEmail: email, orgId: null }, storage.deps);
        expect(storage.stats()).toEqual({ maxOpen: 1, opened: 6 });
    });

    it("covers only the workspace it is asked for", async () => {
        const { db } = makeExportDb(tablesWithFiles());
        const storage = fakeStorage();
        const parts = await buildEverythingArchive(db, { jobId: "job-2", userId, userEmail: email, orgId: org }, storage.deps);
        const zip = await unzip(storage.uploads.get(parts[0].storage_path)!);
        expect(Object.keys(zip.files).some((name) => name.startsWith("files/library/files/"))).toBe(false);
        expect(parts[0].filename).toContain("-org-firm");
        expect(JSON.parse(await zip.file("manifest.json")!.async("string")).workspace).toEqual({ organization_id: org });
    });

    it("splits into numbered parts past the size limit, and leaves out a file no part can hold", async () => {
        const files = storedFiles();
        files.set("documents/u1/project-document/v1.pdf", Buffer.alloc(200, 1));
        const { db } = makeExportDb(tablesWithFiles());
        const storage = fakeStorage(files);
        storage.deps.partMaxBytes = 60;

        const parts = await buildEverythingArchive(db, { jobId: "job-3", userId, userEmail: email, orgId: null }, storage.deps);

        expect(parts.length).toBeGreaterThan(1);
        parts.forEach((part, index) => {
            expect(part.storage_path).toBe(`exports/${userId}/job-3-part-${index + 1}.zip`);
            expect(part.filename).toMatch(new RegExp(`-part-${index + 1}-of-${parts.length}\\.zip$`));
        });
        const listed: string[] = [];
        for (const [index, part] of parts.entries()) {
            const zip = await unzip(storage.uploads.get(part.storage_path)!);
            const manifest = JSON.parse(await zip.file("manifest.json")!.async("string"));
            expect(manifest).toMatchObject({ part: index + 1, parts: parts.length });
            expect(Boolean(zip.file("data/account.json"))).toBe(index === 0);
            const bytes = manifest.files.reduce((sum: number, file: { size_bytes: number }) => sum + file.size_bytes, 0);
            expect(bytes).toBeLessThanOrEqual(60);
            listed.push(...manifest.files.map((file: { path: string }) => file.path));
            expect(manifest.not_included).toContainEqual(
                expect.objectContaining({ key: "documents/u1/project-document/v1.pdf", reason: "too_large", size_bytes: 200 }),
            );
        }
        expect(listed).toHaveLength(5);
    });

    it("fails without leaving a part behind when a stored file cannot be read", async () => {
        const { db } = makeExportDb(tablesWithFiles());
        const files = storedFiles();
        const storage = fakeStorage(files, { failOn: "documents/u1/skill-asset/v1.md" });
        storage.deps.partMaxBytes = 60;

        await expect(
            buildEverythingArchive(db, { jobId: "job-4", userId, userEmail: email, orgId: null }, storage.deps),
        ).rejects.toThrow("storage read failed");
        expect(storage.removed).toEqual([...storage.uploads.keys()]);
        // The scratch files are gone too.
        const leftovers = (await readdir(tmpdir())).filter((name) => name.startsWith("mike-export-"));
        expect(leftovers).toEqual([]);
    });
});

describe("planParts", () => {
    const file = (size: number, name: string) => ({
        key: name,
        path: name,
        kind: "document_version" as const,
        refs: {},
        size_bytes: size,
    });

    it("keeps files in order and closes a part before it passes either limit", () => {
        const parts = planParts([file(40, "a"), file(30, "b"), file(30, "c"), file(10, "d")], 2, { bytes: 70, entries: 100 });
        expect(parts.map((part) => part.map((entry) => entry.key))).toEqual([["a", "b"], ["c", "d"]]);
        const byEntries = planParts([file(1, "a"), file(1, "b"), file(1, "c")], 2, { bytes: 100, entries: 5 });
        // Part 1: 2 fixed entries, the manifest and two files.
        expect(byEntries.map((part) => part.map((entry) => entry.key))).toEqual([["a", "b"], ["c"]]);
    });

    it("always has a first part, even with no files", () => {
        expect(planParts([], 3, { bytes: 1, entries: 10 })).toEqual([[]]);
    });
});
