import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    folderRefusalAfter,
    folderRefusalSentence,
    folderSummarySentence,
    isReadingDocuments,
    newProjectFolderPath,
    projectDeleteMessage,
    projectFolderKind,
    projectFolderName,
    projectsDeleteMessage,
    readingProgressText,
} from "./projectFolders";
import { MikeApiError, folderRefusalOf } from "./mikeApi";

const { getProjectFolderStatus, summarizeLocalFolder, platform } = vi.hoisted(
    () => ({
        getProjectFolderStatus: vi.fn(),
        summarizeLocalFolder: vi.fn(),
        platform: { current: "darwin" },
    }),
);

vi.mock("./mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./mikeApi")>()),
    getProjectFolderStatus,
    summarizeLocalFolder,
}));
vi.mock("./desktopFiles", () => ({
    trashName: () =>
        platform.current === "win32" ? "Recycle Bin" : "Trash",
}));

const refused = { code: "folder_refused" };

beforeEach(() => {
    vi.clearAllMocks();
    platform.current = "darwin";
});

describe("projectFolderName", () => {
    it.each([
        ["Lease matter", "Lease matter"],
        // What stands between two parts of a name becomes " - ".
        ["Smith / Jones: lease", "Smith - Jones - lease"],
        ["Acme\\Beta|Gamma", "Acme - Beta - Gamma"],
        // What no file system accepts is taken out.
        ['What "now"? <draft>*', "What now draft"],
        ["  Spaced   out  ", "Spaced out"],
        // Windows drops trailing dots and spaces without saying so.
        ["Matter no. 12...", "Matter no. 12"],
        ["/Leading", "Leading"],
        // Names Windows keeps for itself.
        ["CON", "_CON"],
        ["???", "Untitled project"],
        ["", "Untitled project"],
    ])("names the folder for %j as %j", (name, folder) => {
        expect(projectFolderName(name)).toBe(folder);
    });

    it("keeps a name within what a file system takes", () => {
        const name = projectFolderName("é".repeat(400));
        expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(240);
        expect(name.length).toBeGreaterThan(0);
    });
});

describe("a long project name", () => {
    it("is cut before its last part, which is kept", () => {
        const cut = projectFolderName(`${"a".repeat(400)}.v2`);
        expect(cut).toMatch(/^a+\.v2$/);
        expect(new TextEncoder().encode(cut).length).toBeLessThanOrEqual(240);
    });

    // An emoji is two units of a string. Half of one is not a character any
    // file system writes, so the folder would not be named as the preview says.
    it("is cut at a whole character, never through one", () => {
        const cut = projectFolderName("🙂".repeat(80));
        expect(cut).toBe("🙂".repeat(60));
        expect(cut.isWellFormed()).toBe(true);
        expect(projectFolderName(`${"🙂".repeat(80)}.v2`)).toBe(`${"🙂".repeat(59)}.v2`);
    });

    // "v. 案…" is part of a name, not an extension to keep whole: kept whole
    // it would be longer than any folder's name can be.
    it("shortens a long name with a dot in it from its end", () => {
        const bytes = (text: string) => new TextEncoder().encode(text).length;
        const cut = projectFolderName(`Smith v. ${"案".repeat(85)}`);
        expect(cut).toBe(`Smith v. ${"案".repeat(77)}`);
        expect(bytes(cut)).toBeLessThanOrEqual(240);
        expect(projectFolderName(`x.${"a".repeat(260)}`)).toBe(`x.${"a".repeat(238)}`);
        // What a cut leaves at the end is not a dot or a space.
        expect(projectFolderName(`${"a".repeat(239)}. b c`)).toBe("a".repeat(239));
        // And when nothing else is left, a name that can be a folder's.
        expect(projectFolderName(`.${" .".repeat(200)} x y`)).toBe("Untitled project");
    });
});

describe("newProjectFolderPath", () => {
    it("follows the name, under Mike's Projects folder", () => {
        const projects = "/Users/ada/Mike/Projects";
        expect(newProjectFolderPath(projects, "")).toBe(projects);
        expect(newProjectFolderPath(projects, "   ")).toBe(projects);
        expect(newProjectFolderPath(projects, "Lease")).toBe(
            "/Users/ada/Mike/Projects/Lease",
        );
        expect(newProjectFolderPath(projects, "Smith / Jones: lease")).toBe(
            "/Users/ada/Mike/Projects/Smith - Jones - lease",
        );
    });

    it("joins the way the computer does", () => {
        expect(
            newProjectFolderPath("C:\\Users\\ada\\Mike\\Projects", "Lease"),
        ).toBe("C:\\Users\\ada\\Mike\\Projects\\Lease");
        expect(newProjectFolderPath("/Users/ada/Mike/Projects/", "Lease")).toBe(
            "/Users/ada/Mike/Projects/Lease",
        );
    });
});

describe("folderSummarySentence", () => {
    it.each([
        [
            { documents: 214, folders: 18, otherFiles: 37 },
            "214 documents in 18 folders. 37 other files will be left out.",
        ],
        [{ documents: 1, folders: 1, otherFiles: 0 }, "1 document."],
        // One folder holding documents is the chosen one: no subfolders.
        [{ documents: 12, folders: 1, otherFiles: 0 }, "12 documents."],
        [
            { documents: 3, folders: 2, otherFiles: 1 },
            "3 documents in 2 folders. 1 other file will be left out.",
        ],
        [{ documents: 0, folders: 0, otherFiles: 0 }, "No documents."],
        [
            { documents: 0, folders: 0, otherFiles: 5 },
            "No documents. 5 other files will be left out.",
        ],
        [
            { documents: 1234, folders: 40, otherFiles: 0 },
            "1,234 documents in 40 folders.",
        ],
        // Folders that were not looked in: the counts say nothing of them.
        [{ documents: 12, folders: 1, otherFiles: 0, unread: 0 }, "12 documents."],
        [
            { documents: 12, folders: 1, otherFiles: 0, unread: 1 },
            "12 documents. 1 folder could not be read and is left out.",
        ],
        [
            { documents: 214, folders: 18, otherFiles: 37, unread: 1200 },
            "214 documents in 18 folders. 37 other files will be left out. 1,200 folders could not be read and are left out.",
        ],
        [
            { documents: 0, folders: 0, otherFiles: 0, unread: 2 },
            "No documents. 2 folders could not be read and are left out.",
        ],
    ])("says %j as %j", (summary, sentence) => {
        expect(folderSummarySentence(summary)).toBe(sentence);
    });
});

describe("folderRefusalSentence", () => {
    it.each([
        ["home", "Your home folder can't be a project. Choose a folder inside it."],
        ["disk", "A whole disk can't be a project. Choose a folder on it."],
        ["system", "This folder belongs to the system or to an app."],
        ["mike_folder", "This is the Mike folder, where Mike keeps its own projects."],
        ["not_found", "This folder can't be found."],
        ["not_this_project", "This folder doesn't hold this project's documents."],
        ["unusable", "This folder can't be used for a project."],
    ] as const)("explains %s", (reason, sentence) => {
        expect(folderRefusalSentence({ reason })).toEqual({
            before: sentence,
            after: "",
        });
    });

    it("names the project a folder is inside, or contains, so it can be linked", () => {
        expect(
            folderRefusalSentence({
                reason: "inside_project",
                projectId: "p1",
                projectName: "Lease",
            }),
        ).toEqual({
            before: "This folder is inside the project ",
            project: { id: "p1", name: "Lease" },
            after: ".",
        });
        expect(
            folderRefusalSentence({
                reason: "contains_project",
                projectId: "p2",
                projectName: "Sale",
            }),
        ).toEqual({
            before: "This folder contains the project ",
            project: { id: "p2", name: "Sale" },
            after: ".",
        });
    });
});

describe("folderRefusalAfter", () => {
    it("is null for a failure that is not a refused folder", async () => {
        expect(await folderRefusalAfter(new Error("offline"), "/a")).toBeNull();
        expect(
            await folderRefusalAfter({ code: "validation_failed" }, "/a"),
        ).toBeNull();
        expect(summarizeLocalFolder).not.toHaveBeenCalled();
    });

    it("uses the reason the answer gave, without asking again", async () => {
        const answered = new MikeApiError({
            message: "This folder can't be used for a project.",
            status: 400,
            code: "folder_refused",
            refusal: { reason: "contains_project", projectId: "p1", projectName: "Acme", extra: 1 },
        });
        expect(await folderRefusalAfter(answered, "/work")).toEqual({
            reason: "contains_project",
            projectId: "p1",
            projectName: "Acme",
        });
        // A reason outside the list is not shown as one.
        const odd = new MikeApiError({ message: "x", status: 400, code: "folder_refused", refusal: { reason: "/etc/passwd" } });
        expect(folderRefusalOf(odd)).toBeNull();
        expect(folderRefusalOf(new MikeApiError({ message: "x", status: 400, code: "other", refusal: { reason: "home" } }))).toBeNull();
        expect(summarizeLocalFolder).not.toHaveBeenCalled();
    });

    it("asks the folder again for the reason", async () => {
        summarizeLocalFolder.mockResolvedValue({
            ok: false,
            folder: "/Users/ada",
            refusal: { reason: "home" },
        });
        expect(await folderRefusalAfter(refused, "/Users/ada")).toEqual({
            reason: "home",
        });
        expect(summarizeLocalFolder).toHaveBeenCalledWith("/Users/ada");
    });

    it("still says the folder is refused when the reason cannot be had", async () => {
        summarizeLocalFolder.mockResolvedValue({
            ok: true,
            folder: "/a",
            name: "a",
            documents: 1,
            folders: 1,
            otherFiles: 0,
        });
        expect(await folderRefusalAfter(refused, "/a")).toEqual({
            reason: "unusable",
        });
        summarizeLocalFolder.mockRejectedValue(new Error("offline"));
        expect(await folderRefusalAfter(refused, "/a")).toEqual({
            reason: "unusable",
        });
    });

    it("does not blame the project that is being pointed at the folder", async () => {
        summarizeLocalFolder.mockResolvedValue({
            ok: false,
            folder: "/a/b",
            refusal: {
                reason: "inside_project",
                projectId: "own",
                projectName: "Lease",
            },
        });
        expect(await folderRefusalAfter(refused, "/a/b", "own")).toEqual({
            reason: "unusable",
        });
        expect(await folderRefusalAfter(refused, "/a/b", "other")).toEqual({
            reason: "inside_project",
            projectId: "own",
            projectName: "Lease",
        });
    });
});

describe("what deleting a project does to its folder", () => {
    it("asks whose the folder is", async () => {
        getProjectFolderStatus.mockResolvedValueOnce({
            folder: "/Users/ada/Mike/Projects/Lease",
            kind: "new",
        });
        expect(await projectFolderKind("p1")).toBe("new");
        getProjectFolderStatus.mockResolvedValueOnce({
            folder: "/Users/ada/Documents/Lease",
            kind: "existing",
        });
        expect(await projectFolderKind("p1")).toBe("existing");
        getProjectFolderStatus.mockResolvedValueOnce({ folder: null, kind: null });
        expect(await projectFolderKind("p1")).toBe("none");
        getProjectFolderStatus.mockRejectedValueOnce(new Error("offline"));
        expect(await projectFolderKind("p1")).toBe("unknown");
        // A folder whose maker was never noted.
        getProjectFolderStatus.mockResolvedValueOnce({ folder: "/Users/ada/Mike/Projects/Lease", kind: null });
        expect(await projectFolderKind("p1")).toBe("unknown");
    });

    it("moves a folder Mike made to the Trash", () => {
        expect(projectDeleteMessage("new")).toBe(
            "Its folder and the documents in it move to the Trash. Its chats and tabular reviews are deleted.",
        );
        platform.current = "win32";
        expect(projectDeleteMessage("new")).toContain(
            "move to the Recycle Bin.",
        );
    });

    it("leaves a folder of the person's own where it is", () => {
        const message = projectDeleteMessage("existing");
        expect(message).toContain(
            "The project is removed from Mike. Your folder and its files stay where they are.",
        );
        expect(message).not.toContain("Trash");
    });

    it("says both when it does not know, and for several projects", () => {
        expect(projectDeleteMessage("unknown")).toContain(
            "A folder Mike made moves to the Trash. A folder of your own stays where it is.",
        );
        expect(projectDeleteMessage("none")).not.toContain("folder");
        expect(projectsDeleteMessage()).toContain(
            "Folders Mike made move to the Trash. Folders of your own stay where they are.",
        );
    });
});

describe("reading progress", () => {
    it("is a count while documents are still being read, and nothing after", () => {
        expect(readingProgressText({ documents: 214, read: 128 })).toBe(
            "Reading documents, 128 of 214",
        );
        expect(isReadingDocuments({ documents: 214, read: 128 })).toBe(true);
        expect(readingProgressText({ documents: 214, read: 214 })).toBeNull();
        expect(readingProgressText({ documents: 0, read: 0 })).toBeNull();
        expect(readingProgressText(null)).toBeNull();
        expect(isReadingDocuments(null)).toBe(false);
    });
});
