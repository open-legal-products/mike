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

import {
    deleteDocument,
    deleteLibraryFolder,
    deleteProject,
    deleteProjectFolder,
    getLocalFilesRevisions,
    getLocalFolders,
} from "./mikeApi";

const fetchMock = vi.fn();
const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const requests = () => fetchMock.mock.calls.map(([url, init]) => `${init?.method ?? "GET"} ${String(url)}`);

beforeEach(() => {
    vi.clearAllMocks();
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

    it("keeps a folder that could not be moved", async () => {
        files.trashFolder.mockResolvedValue(false);
        await expect(deleteProjectFolder("p1", "f-2")).rejects.toThrow(
            "The folder could not be moved to the Trash, so it was not deleted.",
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });
});
