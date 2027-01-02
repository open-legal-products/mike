import { beforeEach, describe, expect, it, vi } from "vitest";

const { getSessionMock } = vi.hoisted(() => ({ getSessionMock: vi.fn() }));
vi.mock("@/app/lib/supabase", () => ({
    supabase: { auth: { getSession: getSessionMock } },
}));
// The window's part: whether the file or folder could be moved to the Trash.
const files = vi.hoisted(() => ({
    trashDocumentFile: vi.fn(),
    trashFolder: vi.fn(),
    trashProjectFolder: vi.fn(),
    trashName: () => "Trash",
}));
vi.mock("./desktopFiles", () => files);
// The desktop app, unless a test says it is the web app.
const target = vi.hoisted(() => ({ desktop: true }));
vi.mock("./target", () => ({
    get DESKTOP() {
        return target.desktop;
    },
}));

import {
    MikeApiError,
    deleteDocument,
    deleteLibraryFolder,
    deleteProject,
    deleteProjectFolder,
    folderRefusalOf,
    getLocalFilesRevisions,
    getLocalFolders,
    getProjectFolderStatus,
    locateProjectFolder,
    saveDocumentEditsAsCopy,
    summarizeLocalFolder,
} from "./mikeApi";

const fetchMock = vi.fn();
const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const requests = () => fetchMock.mock.calls.map(([url, init]) => `${init?.method ?? "GET"} ${String(url)}`);

beforeEach(() => {
    vi.clearAllMocks();
    target.desktop = true;
    getSessionMock.mockResolvedValue({ data: { session: { access_token: "token" } } });
    fetchMock.mockImplementation(async () => json({}));
    vi.stubGlobal("fetch", fetchMock);
});

describe("where the person's folders are", () => {
    it("asks the backend for the Mike folder and its parts", async () => {
        const folders = { folder: "/Users/sam/Mike", library: "/Users/sam/Mike/Library", projects: "/Users/sam/Mike/Projects", exports: "/Users/sam/Mike/Exports" };
        fetchMock.mockImplementation(async () => json(folders));
        expect(await getLocalFolders()).toEqual(folders);
        expect(requests()).toEqual(["GET /api/local-files"]);
    });

    it("asks for the mark of each folder", async () => {
        const revisions = { library: "a.1", projects: { p1: "a.0" } };
        fetchMock.mockImplementation(async () => json(revisions));
        const controller = new AbortController();
        expect(await getLocalFilesRevisions(controller.signal)).toEqual(revisions);
        expect(requests()).toEqual(["GET /api/local-files/revisions"]);
        expect(fetchMock.mock.calls[0][1].signal).toBeDefined();
    });
});

describe("Delete moves to the Trash first", () => {
    it("deletes a document once its file has been moved", async () => {
        files.trashDocumentFile.mockResolvedValue(true);
        await deleteDocument("doc-1");
        expect(files.trashDocumentFile).toHaveBeenCalledWith("doc-1");
        expect(requests()).toEqual(["DELETE /api/single-documents/doc-1"]);
    });

    it("keeps a document whose file could not be moved", async () => {
        files.trashDocumentFile.mockResolvedValue(false);
        await expect(deleteDocument("doc-1")).rejects.toThrow(
            "The file could not be moved to the Trash, so the document was not deleted.",
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("deletes a project once its folder has been moved", async () => {
        files.trashProjectFolder.mockResolvedValue(true);
        await deleteProject("p1");
        expect(files.trashProjectFolder).toHaveBeenCalledWith("p1");
        expect(requests()).toEqual(["DELETE /api/projects/p1"]);
    });

    it("keeps a project whose folder could not be moved", async () => {
        files.trashProjectFolder.mockResolvedValue(false);
        await expect(deleteProject("p1")).rejects.toThrow(
            "The project's folder could not be moved to the Trash, so the project was not deleted.",
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("deletes a folder of the Library or of a project once it has been moved", async () => {
        files.trashFolder.mockResolvedValue(true);
        await deleteLibraryFolder("files", "f-1");
        await deleteProjectFolder("p1", "f-2");
        expect(files.trashFolder.mock.calls).toEqual([["library", "f-1"], ["project", "f-2"]]);
        expect(requests()).toHaveLength(2);
        expect(requests()[1]).toBe("DELETE /api/projects/p1/folders/f-2");
    });

    // The folder is in the Trash, and Mike's own look at the disk took it
    // off its lists before the delete asked. That is the delete done.
    it("counts a folder Mike has already forgotten as deleted", async () => {
        files.trashFolder.mockResolvedValue(true);
        fetchMock.mockImplementation(async () => json({ detail: "Folder not found" }, 404));
        await expect(deleteLibraryFolder("files", "f-1")).resolves.toBeUndefined();
        await expect(deleteProjectFolder("p1", "f-2")).resolves.toBeUndefined();
        expect(requests()).toHaveLength(2);
    });

    it("still fails a folder delete that was refused or went wrong", async () => {
        files.trashFolder.mockResolvedValue(true);
        fetchMock.mockImplementation(async () => json({ detail: "No" }, 403));
        await expect(deleteProjectFolder("p1", "f-2")).rejects.toBeInstanceOf(MikeApiError);
        fetchMock.mockImplementation(async () => {
            throw new TypeError("Failed to fetch");
        });
        await expect(deleteLibraryFolder("files", "f-1")).rejects.toThrow();
    });

    it("tells the web app of a folder that was not there to delete", async () => {
        target.desktop = false;
        files.trashFolder.mockResolvedValue(true);
        fetchMock.mockImplementation(async () => json({ detail: "Folder not found" }, 404));
        await expect(deleteProjectFolder("p1", "f-2")).rejects.toMatchObject({ status: 404 });
    });

    it("keeps a folder that could not be moved", async () => {
        files.trashFolder.mockResolvedValue(false);
        await expect(deleteProjectFolder("p1", "f-2")).rejects.toThrow(
            "The folder could not be moved to the Trash, so it was not deleted.",
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe("a project's folder", () => {
    const body = () => JSON.parse(String(fetchMock.mock.calls.at(-1)![1].body));

    it("asks where it is and how far reading has got", async () => {
        const status = { folder: "/Users/sam/Documents/Lease", kind: "existing", missing: false, documents: 40, read: 12, unreadable: 0 };
        fetchMock.mockImplementation(async () => json(status));
        expect(await getProjectFolderStatus("p 1")).toEqual(status);
        expect(requests()).toEqual(["GET /api/local-files/projects/p%201"]);
    });

    it("asks what a folder holds before a project is made from it", async () => {
        const summary = { ok: true, folder: "/Users/sam/Documents/Lease", name: "Lease", documents: 40, folders: 3, otherFiles: 1 };
        fetchMock.mockImplementation(async () => json(summary));
        expect(await summarizeLocalFolder("/Users/sam/Documents/Lease")).toEqual(summary);
        expect(requests()).toEqual(["POST /api/local-files/folder"]);
        expect(body()).toEqual({ path: "/Users/sam/Documents/Lease" });
    });

    it("says where a moved folder is now", async () => {
        fetchMock.mockImplementation(async () => json({ ok: true, folder: "/Users/sam/Archive/Lease" }));
        expect(await locateProjectFolder("p 1", "/Users/sam/Archive/Lease")).toEqual({ ok: true, folder: "/Users/sam/Archive/Lease" });
        expect(requests()).toEqual(["POST /api/local-files/projects/p%201/locate"]);
        expect(body()).toEqual({ path: "/Users/sam/Archive/Lease" });
    });

    it("says a folder known only by names is the project's, with the person's word for it", async () => {
        const unsure = { ok: false, folder: "/Users/sam/Archive/Lease", reason: "only_names" };
        fetchMock.mockImplementation(async () => json(unsure));
        expect(await locateProjectFolder("p1", "/Users/sam/Archive/Lease")).toEqual(unsure);
        expect(body()).toEqual({ path: "/Users/sam/Archive/Lease" });

        fetchMock.mockImplementation(async () => json({ ok: true, folder: "/Users/sam/Archive/Lease" }));
        expect(await locateProjectFolder("p1", "/Users/sam/Archive/Lease", true)).toMatchObject({ ok: true });
        expect(body()).toEqual({ path: "/Users/sam/Archive/Lease", confirmed: true });
    });

    it("keeps proposed edits as a copy beside the original", async () => {
        const saved = {
            ok: true,
            filename: "Lease (Mike's edits).docx",
            accepted_edit_ids: ["e1", "e2"],
            // What the document shows now that the proposal is decided.
            version_id: "version-file",
            download_url: "/documents/doc-1/download",
        };
        fetchMock.mockImplementation(async () => json(saved));
        expect(await saveDocumentEditsAsCopy("doc 1")).toEqual(saved);
        expect(requests()).toEqual(["POST /api/single-documents/doc%201/edits/save-copy"]);
    });

    // The server could not read what the document shows; the copy is saved all the same.
    it("answers null for the version when the server did not say", async () => {
        fetchMock.mockImplementation(async () =>
            json({ ok: true, filename: "Lease (Mike's edits).docx", accepted_edit_ids: ["e1"] }));
        expect(await saveDocumentEditsAsCopy("doc 1")).toMatchObject({ version_id: null, download_url: null });
    });
});

describe("why a folder was refused", () => {
    const refusedWith = async (refusal: unknown) => {
        fetchMock.mockImplementation(async () =>
            json({ detail: "This folder cannot be a project.", code: "folder_refused", ...(refusal === undefined ? {} : { refusal }) }, 409),
        );
        return locateProjectFolder("p1", "/Users/sam").catch((error: unknown) => error);
    };

    it("carries a plain reason", async () => {
        const error = await refusedWith({ reason: "home" });
        expect(error).toBeInstanceOf(MikeApiError);
        expect(folderRefusalOf(error)).toEqual({ reason: "home" });
        // Said of a folder a project is pointed at that holds none of its documents.
        expect(folderRefusalOf(await refusedWith({ reason: "not_this_project" }))).toEqual({
            reason: "not_this_project",
        });
    });

    it("names the project the folder is inside, or contains", async () => {
        expect(folderRefusalOf(await refusedWith({ reason: "inside_project", projectId: "p2", projectName: "Acme" }))).toEqual({
            reason: "inside_project",
            projectId: "p2",
            projectName: "Acme",
        });
        expect(folderRefusalOf(await refusedWith({ reason: "contains_project", projectId: "p3", projectName: "Globex" }))).toEqual({
            reason: "contains_project",
            projectId: "p3",
            projectName: "Globex",
        });
    });

    it("is null when the answer does not say why in a way the page knows", async () => {
        expect(folderRefusalOf(await refusedWith(undefined))).toBeNull();
        expect(folderRefusalOf(await refusedWith({ reason: 7 }))).toBeNull();
        expect(folderRefusalOf(await refusedWith({ reason: "weather" }))).toBeNull();
        expect(folderRefusalOf(await refusedWith({ reason: "inside_project", projectId: "p2" }))).toBeNull();
        expect(folderRefusalOf(await refusedWith({ reason: "inside_project", projectName: "Acme" }))).toBeNull();
    });

    it("is null for any other failure", async () => {
        fetchMock.mockImplementation(async () => json({ detail: "Not found", code: "not_found" }, 404));
        expect(folderRefusalOf(await locateProjectFolder("p1", "/nowhere").catch((error: unknown) => error))).toBeNull();
        expect(folderRefusalOf(new Error("offline"))).toBeNull();
    });
});
