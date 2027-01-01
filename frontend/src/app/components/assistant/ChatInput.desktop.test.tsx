import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearToasts, getSnapshot } from "@mike/client";
import { useUserProfile } from "@/app/contexts/UserProfileContext";
import { uploadProjectDocuments } from "@/app/lib/mikeApi";

// The desktop app (frontend/desktopBuild.ts): a document added to a chat is
// a file in the person's folder. The composer says Add, takes a folder
// dragged from Finder, and confirms what was added.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));
vi.mock(
    "@/app/components/sharing",
    () => import("@/app/components/sharing/desktop"),
);

const { showDocumentFile } = vi.hoisted(() => ({ showDocumentFile: vi.fn() }));
vi.mock("@/app/lib/desktopFiles", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/desktopFiles")>()),
    showDocumentFile,
}));

vi.mock("@/app/lib/mikeApi", () => ({
    listSkills: vi.fn(async () => []),
    listDocumentVersions: vi.fn(),
    uploadStandaloneDocument: vi.fn(),
    uploadProjectDocuments: vi.fn(),
    uploadStandaloneDocuments: vi.fn(),
}));
vi.mock("@/app/contexts/UserProfileContext", () => ({
    useUserProfile: vi.fn(),
}));
vi.mock("@/app/hooks/useConfiguredModels", () => ({
    useConfiguredModels: () => [],
}));
vi.mock("@/app/hooks/useOllamaModels", () => ({
    useOllamaModels: () => [],
}));
vi.mock("@/app/lib/modelAvailability", () => ({
    getModelProvider: vi.fn(),
    isModelAvailable: vi.fn(() => true),
}));
vi.mock("./ModelToggle", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./ModelToggle")>()),
    ModelToggle: () => null,
}));
vi.mock("./UploadOverlay", () => ({
    UploadOverlay: ({ warning }: { warning?: string | null }) =>
        warning ? <p role="alert">{warning}</p> : null,
}));
vi.mock("../shared/FileTypeIcon", () => ({ FileTypeIcon: () => null }));
vi.mock("../modals/AddDocumentsModal", () => ({
    AddDocumentsModal: () => null,
}));
vi.mock("./AssistantSkillModal", () => ({
    AssistantSkillModal: () => null,
}));
vi.mock("../playbooks/PlaybookPickerModal", () => ({
    PlaybookPickerModal: () => null,
}));
vi.mock("../popups/ApiKeyMissingPopup", () => ({
    ApiKeyMissingPopup: () => null,
}));

import { ChatInput } from "./ChatInput";

class ResizeObserverMock {
    observe() {}
    disconnect() {}
    unobserve() {}
}

const pdf = (name: string) => new File(["%PDF"], name, { type: "application/pdf" });

/** What the browser hands over for a file or folder dragged in from Finder. */
function fileEntry(file: File) {
    return {
        isFile: true,
        isDirectory: false,
        name: file.name,
        file: (resolve: (file: File) => void) => resolve(file),
    };
}
function folderEntry(name: string, children: unknown[]) {
    return {
        isFile: false,
        isDirectory: true,
        name,
        createReader: () => {
            let read = false;
            return {
                readEntries: (resolve: (entries: unknown[]) => void) => {
                    resolve(read ? [] : children);
                    read = true;
                },
            };
        },
    };
}

function completed(inputs: Array<{ file: File; clientId: string }>) {
    return inputs.map(({ file, clientId }, index) => ({
        clientId,
        filename: file.name,
        status: "completed" as const,
        result: { id: `added-${index}`, filename: file.name, file_type: "pdf" },
        errorCode: null,
    }));
}

beforeEach(() => {
    vi.clearAllMocks();
    clearToasts();
    window.localStorage.clear();
    vi.stubGlobal("ResizeObserver", ResizeObserverMock);
    vi.mocked(useUserProfile).mockReturnValue({
        profile: { openRouterModels: [], vercelModels: [], openCodeGoModels: [], apiKeys: {} },
        loading: false,
        apiKeysDegraded: false,
    } as unknown as ReturnType<typeof useUserProfile>);
    vi.mocked(uploadProjectDocuments).mockImplementation(
        (async (_projectId: string, inputs: Array<{ file: File; clientId: string }>) =>
            completed(inputs)) as never,
    );
});

function renderInput() {
    render(<ChatInput onSubmit={vi.fn()} onCancel={vi.fn()} isLoading={false} projectId="p1" />);
}

describe("ChatInput in the desktop app", () => {
    it("says Add Documents where the web app says Upload Documents", async () => {
        const user = userEvent.setup();
        renderInput();
        expect(screen.getByLabelText("Add Documents")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Add to message" }));
        expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
            "Add Documents",
            "Saved Documents",
            "Skills",
            "Playbooks",
        ]);
    });

    it("adds the documents inside a folder dragged in from Finder", async () => {
        renderInput();
        const lease = pdf("Lease.pdf");
        const letter = pdf("Side letter.pdf");
        const folder = folderEntry("Diligence", [
            fileEntry(lease),
            folderEntry("Signed", [fileEntry(letter)]),
        ]);
        fireEvent.drop(window, {
            dataTransfer: {
                types: ["Files"],
                // The folder itself is all the browser lists as a file.
                files: [new File([], "Diligence")],
                items: [{ kind: "file", webkitGetAsEntry: () => folder }],
            },
        });

        await waitFor(() => expect(uploadProjectDocuments).toHaveBeenCalledOnce());
        const inputs = vi.mocked(uploadProjectDocuments).mock.calls[0][1];
        expect(inputs.map(({ file }) => file)).toEqual([lease, letter]);

        // And says so, with the way to the first of them.
        await waitFor(() =>
            expect(getSnapshot()[0]).toMatchObject({ title: "Added", message: "2 documents" }),
        );
        showDocumentFile.mockResolvedValue(true);
        await getSnapshot()[0].actions![0].onClick();
        expect(showDocumentFile).toHaveBeenCalledWith("added-0");
    });

    // A folder can hold any number of documents. More than are added at
    // once adds none of them, and says so, as the documents table does.
    it("adds nothing from a folder with more documents than are added at once", async () => {
        renderInput();
        const folder = folderEntry(
            "Everything",
            Array.from({ length: 501 }, (_, index) => fileEntry(pdf(`Document ${index}.pdf`))),
        );
        fireEvent.drop(window, {
            dataTransfer: {
                types: ["Files"],
                files: [new File([], "Everything")],
                items: [{ kind: "file", webkitGetAsEntry: () => folder }],
            },
        });
        expect(await screen.findByRole("alert")).toHaveTextContent(
            "You can add up to 500 supported documents at a time. Nothing was added.",
        );
        expect(uploadProjectDocuments).not.toHaveBeenCalled();
    });

    // Word's lock on an open document ("~$Lease.docx") ends in .docx and is
    // not a document: it is not counted towards the most that are added at
    // once, is not added, and nothing is said of it.
    it("does not count or add the files in a folder that nobody chose", async () => {
        renderInput();
        const documents = Array.from({ length: 500 }, (_, index) => pdf(`Document ${index}.pdf`));
        const folder = folderEntry("Everything", [
            ...documents.map((document) => fileEntry(document)),
            fileEntry(new File(["x"], "~$Lease.docx")),
            fileEntry(new File(["x"], "._Lease.pdf")),
        ]);
        fireEvent.drop(window, {
            dataTransfer: {
                types: ["Files"],
                files: [new File([], "Everything")],
                items: [{ kind: "file", webkitGetAsEntry: () => folder }],
            },
        });

        await waitFor(() => expect(uploadProjectDocuments).toHaveBeenCalledOnce());
        const inputs = vi.mocked(uploadProjectDocuments).mock.calls[0][1];
        expect(inputs.map(({ file }) => file)).toEqual(documents);
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("names a dropped file it does not open", async () => {
        renderInput();
        const notes = new File(["x"], "Notes.txt", { type: "text/plain" });
        fireEvent.drop(window, {
            dataTransfer: {
                types: ["Files"],
                files: [notes],
                items: [{ kind: "file", webkitGetAsEntry: () => fileEntry(notes) }],
            },
        });
        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Notes.txt was not added. Mike opens PDF, Word, Excel and PowerPoint files.",
        );
        expect(uploadProjectDocuments).not.toHaveBeenCalled();
    });
});
