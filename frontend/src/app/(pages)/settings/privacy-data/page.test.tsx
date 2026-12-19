import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    bulkDeleteLibraryDocuments,
    deleteAllChats,
    deleteAllData,
    deleteAllLibrary,
    deleteAllMemories,
    deleteAllPlaybooks,
    deleteAllProjects,
    deleteAllSkills,
    deleteAllTabularReviews,
    listLibraryDocumentIds,
    downloadUserExport,
    getUserExportStatus,
    startUserExport,
} from "@/app/lib/mikeApi";
import { subscribePlaybookRunChanges } from "@/app/lib/playbookRunActivity";
import PrivacyDataPage from "./page";
import { subscribeProjectChanges } from "@/app/lib/projectChanges";
import { subscribeTabularReviewChanges } from "@/app/lib/tabularReviewChanges";
import { ToastViewportUI, clearToasts } from "@mike/ui";

// The export buttons drive the async job flow: schedule → poll → download.
// These tests pin that wiring (start called with the right type, download
// only after the poll reports done) — the job itself is backend-tested.

vi.mock("@/app/lib/mikeApi", () => ({
    deleteAllChats: vi.fn(),
    deleteAllData: vi.fn(),
    deleteAllLibrary: vi.fn(),
    deleteAllMemories: vi.fn(),
    deleteAllPlaybooks: vi.fn(),
    deleteAllProjects: vi.fn(),
    deleteAllSkills: vi.fn(),
    deleteAllTabularReviews: vi.fn(),
    listLibraryDocumentIds: vi.fn(),
    bulkDeleteLibraryDocuments: vi.fn(),
    startUserExport: vi.fn(),
    getUserExportStatus: vi.fn(),
    downloadUserExport: vi.fn(),
    isMfaRequiredError: () => false,
    reportedUpstreamMessage: () => null,
}));

const chatHistory = vi.hoisted(() => ({
    loadChats: vi.fn(),
    setCurrentChatId: vi.fn(),
}));

vi.mock("@/app/contexts/ChatHistoryContext", () => ({
    useChatHistoryContext: () => chatHistory,
}));

// The active workspace, which every "Delete all" is limited to. Null is the
// default outside a provider, where the page deletes in Personal.
const workspaceState = vi.hoisted(() => ({
    workspaceId: null as string | null,
    activeOrganization: null as {
        id: string;
        name: string;
        role?: string;
        allow_member_exports?: boolean;
        allow_member_deletes?: boolean;
    } | null,
    organizations: [] as { id: string; name: string }[] | null,
}));

vi.mock("@/app/contexts/WorkspaceContext", async (importOriginal) => ({
    ...(await importOriginal<
        typeof import("@/app/contexts/WorkspaceContext")
    >()),
    useWorkspace: () => workspaceState,
}));

vi.mock("@/app/components/popups/MfaVerificationPopup", () => ({
    MfaVerificationPopup: () => null,
    needsMfaVerification: async () => false,
}));

const NONE = { deleted: 0, kept: 0 };
const NOTHING_KEPT = {
    projects: NONE,
    chats: NONE,
    tabular_reviews: NONE,
    library: NONE,
    playbooks: NONE,
    skills: NONE,
};

const mockedStart = vi.mocked(startUserExport);
const mockedStatus = vi.mocked(getUserExportStatus);
const mockedDownload = vi.mocked(downloadUserExport);
const mockedDeleteMemories = vi.mocked(deleteAllMemories);
const mockedDeleteChats = vi.mocked(deleteAllChats);

beforeEach(() => {
    vi.clearAllMocks();
    workspaceState.workspaceId = null;
    workspaceState.activeOrganization = null;
    workspaceState.organizations = [];
    // The page shortens its poll interval to 10ms under NODE_ENV=test, so
    // these tests run on real timers (fake timers fight userEvent).
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("privacy-data async exports", () => {
    it("schedules the job, polls to done, then downloads the artifact", async () => {
        mockedStart.mockResolvedValue({ export_id: "job-9" });
        mockedStatus
            .mockResolvedValueOnce({ status: "pending" })
            .mockResolvedValueOnce({
                status: "done",
                filename: "mike-chat-export-u1.json",
            });
        mockedDownload.mockResolvedValue({
            blob: new Blob(["{}"], { type: "application/json" }),
            filename: "mike-chat-export-u1.json",
        });
        // jsdom has no createObjectURL.
        globalThis.URL.createObjectURL = vi.fn(() => "blob:mock");
        globalThis.URL.revokeObjectURL = vi.fn();

        render(<PrivacyDataPage />);
        await userEvent.click(
            screen.getByRole("button", { name: "Export chats" }),
        );

        await waitFor(() =>
            expect(mockedDownload).toHaveBeenCalledWith("job-9"),
        );
        expect(mockedStart).toHaveBeenCalledWith("chats", {
            workspace: "personal",
        });
        expect(mockedStatus).toHaveBeenCalledTimes(2);
    });

    it("surfaces a failed build in a toast instead of downloading anything", async () => {
        const alertSpy = vi
            .spyOn(window, "alert")
            .mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
        clearToasts();
        mockedStart.mockResolvedValue({ export_id: "job-9" });
        mockedStatus.mockResolvedValue({ status: "failed" });

        render(
            <>
                <PrivacyDataPage />
                <ToastViewportUI />
            </>,
        );
        await userEvent.click(
            screen.getByRole("button", { name: "Export chats" }),
        );

        const toast = await screen.findByRole("alert");
        expect(toast).toHaveTextContent("Couldn't export your chats");
        expect(toast).toHaveTextContent(
            "Mike couldn't build the export. Try again, and contact support if it keeps happening.",
        );
        expect(
            screen.getByRole("button", { name: "Retry" }),
        ).toBeInTheDocument();
        expect(alertSpy).not.toHaveBeenCalled();
        expect(mockedStart).toHaveBeenCalledWith("chats", {
            workspace: "personal",
        });
        expect(mockedDownload).not.toHaveBeenCalled();
        clearToasts();
    });

    it("exports app and project memory as a ZIP archive", async () => {
        mockedStart.mockResolvedValue({ export_id: "job-memory" });
        mockedStatus.mockResolvedValue({
            status: "done",
            filename: "mike-memory-export.zip",
        });
        mockedDownload.mockResolvedValue({
            blob: new Blob(["zip"], { type: "application/zip" }),
            filename: "mike-memory-export.zip",
        });
        globalThis.URL.createObjectURL = vi.fn(() => "blob:memory");
        globalThis.URL.revokeObjectURL = vi.fn();

        render(<PrivacyDataPage />);
        await userEvent.click(
            screen.getByRole("button", { name: "Export memory" }),
        );

        await waitFor(() =>
            expect(mockedDownload).toHaveBeenCalledWith("job-memory"),
        );
        expect(mockedStart).toHaveBeenCalledWith("memory-zip", {
            workspace: "personal",
        });
    });

    it("confirms and deletes app and private-project memory", async () => {
        mockedDeleteMemories.mockResolvedValue();

        render(<PrivacyDataPage />);
        await userEvent.click(
            screen.getByRole("button", { name: "Delete all memory" }),
        );

        // With only Personal there is no other workspace to tell it from.
        expect(screen.getByText("Delete all memory?")).toBeVisible();
        expect(screen.queryByText(/Deletes data in/)).toBeNull();
        expect(screen.queryByText(/other workspaces/)).toBeNull();
        expect(
            screen.getAllByText(/private projects you created/i),
        ).toHaveLength(2);
        const confirmButtons = screen.getAllByRole("button", {
            name: "Delete",
        });
        await userEvent.click(confirmButtons.at(-1)!);

        await waitFor(() =>
            expect(mockedDeleteMemories).toHaveBeenCalledWith("personal"),
        );
    });

    it("names Personal in a deletion's confirmation to someone who also belongs to an organization", async () => {
        workspaceState.organizations = [{ id: "org-1", name: "Acme LLP" }];
        mockedDeleteMemories.mockResolvedValue();

        render(<PrivacyDataPage />);
        // Settings lists the page under Workspace, so the page itself does
        // not say that it covers this workspace only.
        expect(screen.queryByText(/Personal only/)).toBeNull();
        await userEvent.click(
            screen.getByRole("button", { name: "Delete all memory" }),
        );
        expect(screen.getByText("Delete all memory in Personal?")).toBeVisible();
        expect(
            screen.getByText(/This permanently deletes your Personal memory/),
        ).toBeVisible();
    });

    it("deletes in the active organization only, and names it when confirming", async () => {
        workspaceState.workspaceId = "org-1";
        workspaceState.activeOrganization = {
            id: "org-1",
            name: "Acme LLP",
            role: "member",
            allow_member_deletes: true,
        };
        workspaceState.organizations = [workspaceState.activeOrganization];
        mockedDeleteChats.mockResolvedValue({ deleted: 2, kept: 0 });

        render(<PrivacyDataPage />);
        expect(screen.queryByText(/Acme LLP only/)).toBeNull();
        // The rows describe what is deleted here, not Personal's private projects.
        expect(
            screen.getByText("Permanently delete your memory."),
        ).toBeVisible();
        expect(
            screen.queryByText(/private projects you created/i),
        ).not.toBeInTheDocument();

        await userEvent.click(
            screen.getByRole("button", { name: "Delete all chats" }),
        );
        expect(screen.getByText("Delete all chats in Acme LLP?")).toBeVisible();
        expect(screen.queryByText(/other workspaces/)).toBeNull();
        await userEvent.click(
            screen.getAllByRole("button", { name: "Delete" }).at(-1)!,
        );

        await waitFor(() =>
            expect(mockedDeleteChats).toHaveBeenCalledWith("org-1"),
        );
    });

    it("says how many chats were kept because the person is a viewer", async () => {
        clearToasts();
        mockedDeleteChats.mockResolvedValue({ deleted: 12, kept: 3 });

        render(
            <>
                <PrivacyDataPage />
                <ToastViewportUI />
            </>,
        );
        await userEvent.click(
            screen.getByRole("button", { name: "Delete all chats" }),
        );
        await userEvent.click(
            screen.getAllByRole("button", { name: "Delete" }).at(-1)!,
        );

        expect(
            await screen.findByText(
                "Deleted 12 chats. 3 were kept because you're a viewer in those projects, or no longer have access.",
            ),
        ).toBeVisible();
        clearToasts();
    });

    it("says nothing extra when every review was deleted", async () => {
        clearToasts();
        vi.mocked(deleteAllTabularReviews).mockResolvedValue({ deleted: 4, kept: 0 });

        render(
            <>
                <PrivacyDataPage />
                <ToastViewportUI />
            </>,
        );
        await userEvent.click(
            screen.getByRole("button", { name: "Delete all tabular reviews" }),
        );
        await userEvent.click(
            screen.getAllByRole("button", { name: "Delete" }).at(-1)!,
        );

        await waitFor(() =>
            expect(deleteAllTabularReviews).toHaveBeenCalledWith("personal"),
        );
        expect(screen.queryByText("Some items were kept")).toBeNull();
    });

    it.each([
        [
            "Delete all playbooks",
            deleteAllPlaybooks,
            { deleted: 3, kept: 1 },
            "Deleted 3 playbooks and reviews. 1 was kept because you're no longer the playbook's owner.",
        ],
        [
            "Delete all skills",
            deleteAllSkills,
            { deleted: 1, kept: 2 },
            "Deleted 1 skill. 2 were kept because you're no longer their owner, or no longer have access.",
        ],
    ] as const)("%s says how many it kept", async (name, remove, outcome, notice) => {
        clearToasts();
        vi.mocked(remove).mockResolvedValue(outcome);

        render(
            <>
                <PrivacyDataPage />
                <ToastViewportUI />
            </>,
        );
        await userEvent.click(screen.getByRole("button", { name }));
        await userEvent.click(
            screen.getAllByRole("button", { name: "Delete" }).at(-1)!,
        );

        expect(await screen.findByText(notice)).toBeVisible();
        clearToasts();
    });

    it("Delete all data says, kind by kind, what it kept", async () => {
        clearToasts();
        vi.mocked(deleteAllData).mockResolvedValue({
            ...NOTHING_KEPT,
            chats: { deleted: 5, kept: 1 },
            skills: { deleted: 0, kept: 1 },
        });

        render(
            <>
                <PrivacyDataPage />
                <ToastViewportUI />
            </>,
        );
        await userEvent.click(screen.getByRole("button", { name: "Delete everything" }));
        await userEvent.click(
            screen.getAllByRole("button", { name: "Delete" }).at(-1)!,
        );

        expect(
            await screen.findByText(
                "Deleted 5 chats. 1 was kept because you're a viewer in that project, or no longer have access. Deleted 0 skills. 1 was kept because you're no longer its owner, or no longer have access.",
            ),
        ).toBeVisible();
        clearToasts();
    });

    it("reloads chats, projects and reviews when Delete everything fails part-way", async () => {
        clearToasts();
        vi.spyOn(console, "error").mockImplementation(() => {});
        chatHistory.loadChats.mockClear();
        const projects = vi.fn();
        const reviews = vi.fn();
        const stopProjects = subscribeProjectChanges(projects);
        const stopReviews = subscribeTabularReviewChanges(reviews);
        vi.mocked(deleteAllData).mockRejectedValue(
            Object.assign(new Error("library failed"), { status: 500 }),
        );

        render(
            <>
                <PrivacyDataPage />
                <ToastViewportUI />
            </>,
        );
        await userEvent.click(screen.getByRole("button", { name: "Delete everything" }));
        await userEvent.click(
            screen.getAllByRole("button", { name: "Delete" }).at(-1)!,
        );

        // Projects and chats it deleted before failing must leave the lists.
        await waitFor(() => expect(chatHistory.loadChats).toHaveBeenCalled());
        expect(projects).toHaveBeenCalled();
        expect(reviews).toHaveBeenCalled();
        stopProjects();
        stopReviews();
        clearToasts();
    });

    it("re-asks for confirmation when Retry follows a failed deletion", async () => {
        clearToasts();
        vi.spyOn(console, "error").mockImplementation(() => {});
        mockedDeleteMemories.mockRejectedValue(
            Object.assign(new Error("boom"), { status: 500 }),
        );

        render(
            <>
                <PrivacyDataPage />
                <ToastViewportUI />
            </>,
        );
        await userEvent.click(
            screen.getByRole("button", { name: "Delete all memory" }),
        );
        await userEvent.click(
            screen.getAllByRole("button", { name: "Delete" }).at(-1)!,
        );
        await waitFor(() => expect(mockedDeleteMemories).toHaveBeenCalledOnce());

        await userEvent.click(
            await screen.findByRole("button", { name: "Retry" }),
        );

        // Nothing is erased straight from the toast; the dialog comes back.
        expect(mockedDeleteMemories).toHaveBeenCalledOnce();
        expect(await screen.findByText("Delete all memory?")).toBeVisible();
        clearToasts();
    });

    it("exports the active organization's data when its owners allow members to", async () => {
        workspaceState.workspaceId = "org-1";
        workspaceState.activeOrganization = {
            id: "org-1",
            name: "Acme LLP",
            role: "admin",
            allow_member_exports: true,
            allow_member_deletes: false,
        };
        workspaceState.organizations = [workspaceState.activeOrganization];
        mockedStart.mockRejectedValue(new Error("stop after scheduling"));
        vi.spyOn(console, "error").mockImplementation(() => {});

        render(<PrivacyDataPage />);
        expect(screen.getByText("Export data")).toBeVisible();
        expect(screen.queryByText(/Acme LLP only/)).toBeNull();
        // Bulk deletion is not this member's to do here.
        expect(screen.queryByText("Delete data")).toBeNull();

        await userEvent.click(
            screen.getByRole("button", { name: "Export chats" }),
        );
        await waitFor(() =>
            expect(mockedStart).toHaveBeenCalledWith("chats", {
                workspace: "org-1",
            }),
        );
    });

    it("explains, rather than offering nothing, when the owners allow neither", async () => {
        workspaceState.workspaceId = "org-1";
        workspaceState.activeOrganization = {
            id: "org-1",
            name: "Acme LLP",
            role: "member",
        };
        workspaceState.organizations = [workspaceState.activeOrganization];

        render(<PrivacyDataPage />);

        expect(screen.getByText("Managed by your organization")).toBeVisible();
        expect(screen.queryByRole("button", { name: /^Export/ })).toBeNull();
        expect(screen.queryByRole("button", { name: /^Delete/ })).toBeNull();
    });

    it("offers an organization's owners everything", async () => {
        workspaceState.workspaceId = "org-1";
        workspaceState.activeOrganization = {
            id: "org-1",
            name: "Acme LLP",
            role: "owner",
        };
        workspaceState.organizations = [workspaceState.activeOrganization];

        render(<PrivacyDataPage />);

        expect(screen.getByText("Export data")).toBeVisible();
        expect(screen.getByText("Delete data")).toBeVisible();
    });

    it("lists every export and deletion, with everything last in each", () => {
        render(<PrivacyDataPage />);

        const exports = screen
            .getAllByRole("button", { name: /^Export / })
            .map((button) => button.getAttribute("aria-label"));
        expect(exports).toEqual([
            "Export chats",
            "Export projects",
            "Export library",
            "Export tabular reviews",
            "Export playbooks",
            "Export skills",
            "Export memory",
            "Export everything",
        ]);
        const deletes = screen
            .getAllByRole("button", { name: /^Delete / })
            .map((button) => button.getAttribute("aria-label"));
        expect(deletes).toEqual([
            "Delete all chats",
            "Delete all projects",
            "Delete all library files",
            "Delete all tabular reviews",
            "Delete all playbooks",
            "Delete all skills",
            "Delete all memory",
            "Delete everything",
        ]);
    });

    it.each([
        ["Export projects", "projects"],
        ["Export library", "library"],
        ["Export playbooks", "playbooks"],
        ["Export skills", "skills"],
    ] as const)("%s schedules the %s export", async (name, type) => {
        mockedStart.mockResolvedValue({ export_id: `job-${type}` });
        mockedStatus.mockResolvedValue({
            status: "done",
            filename: `mike-${type}-export.json`,
        });
        mockedDownload.mockResolvedValue({
            blob: new Blob(["{}"], { type: "application/json" }),
            filename: `mike-${type}-export.json`,
        });
        globalThis.URL.createObjectURL = vi.fn(() => "blob:mock");
        globalThis.URL.revokeObjectURL = vi.fn();

        render(<PrivacyDataPage />);
        await userEvent.click(screen.getByRole("button", { name }));

        await waitFor(() =>
            expect(mockedDownload).toHaveBeenCalledWith(`job-${type}`),
        );
        expect(mockedStart).toHaveBeenCalledWith(type, {
            workspace: "personal",
        });
    });

    it.each([
        ["Delete all projects", "Delete all projects?", deleteAllProjects],
        ["Delete all library files", "Delete all library files?", deleteAllLibrary],
        [
            "Delete all tabular reviews",
            "Delete all tabular reviews?",
            deleteAllTabularReviews,
        ],
        ["Delete all playbooks", "Delete all playbooks?", deleteAllPlaybooks],
        ["Delete all skills", "Delete all skills?", deleteAllSkills],
    ] as const)(
        "%s confirms, then deletes in the active workspace",
        async (name, title, remove) => {
            vi.mocked(remove).mockResolvedValue(NONE);

            render(<PrivacyDataPage />);
            await userEvent.click(screen.getByRole("button", { name }));
            expect(screen.getByText(title)).toBeVisible();
            expect(remove).not.toHaveBeenCalled();
            await userEvent.click(
                screen.getByRole("button", { name: "Delete" }),
            );

            await waitFor(() =>
                expect(remove).toHaveBeenCalledWith("personal"),
            );
        },
    );

    it("deletes all data in one request, then reloads the chat list", async () => {
        vi.mocked(deleteAllData).mockResolvedValue(NOTHING_KEPT);

        render(<PrivacyDataPage />);
        await userEvent.click(
            screen.getByRole("button", { name: "Delete everything" }),
        );
        expect(screen.getByText("Delete all data?")).toBeVisible();
        // Once in the row, once in the confirmation.
        expect(
            screen.getAllByText(/Your account and its settings stay/),
        ).toHaveLength(2);
        await userEvent.click(screen.getByRole("button", { name: "Delete" }));

        await waitFor(() =>
            expect(deleteAllData).toHaveBeenCalledWith("personal"),
        );
        expect(deleteAllChats).not.toHaveBeenCalled();
        expect(deleteAllProjects).not.toHaveBeenCalled();
        await waitFor(() => expect(chatHistory.loadChats).toHaveBeenCalled());
        expect(chatHistory.setCurrentChatId).toHaveBeenCalledWith(null);
    });

    it.each([
        ["Delete all playbooks", deleteAllPlaybooks],
        ["Delete everything", deleteAllData],
    ] as const)("%s refreshes the sidebar's playbook reviews", async (name, remove) => {
        vi.mocked(remove).mockResolvedValue(NOTHING_KEPT as never);
        const runsChanged = vi.fn();
        const unsubscribe = subscribePlaybookRunChanges(runsChanged);
        try {
            render(<PrivacyDataPage />);
            await userEvent.click(screen.getByRole("button", { name }));
            await userEvent.click(screen.getByRole("button", { name: "Delete" }));
            await waitFor(() => expect(runsChanged).toHaveBeenCalledOnce());
        } finally {
            unsubscribe();
        }
    });

    it("leaves the sidebar's playbook reviews alone after deleting skills", async () => {
        vi.mocked(deleteAllSkills).mockResolvedValue(NONE);
        const runsChanged = vi.fn();
        const unsubscribe = subscribePlaybookRunChanges(runsChanged);
        try {
            render(<PrivacyDataPage />);
            await userEvent.click(screen.getByRole("button", { name: "Delete all skills" }));
            await userEvent.click(screen.getByRole("button", { name: "Delete" }));
            await waitFor(() => expect(deleteAllSkills).toHaveBeenCalled());
            expect(runsChanged).not.toHaveBeenCalled();
        } finally {
            unsubscribe();
        }
    });

    it("refreshes the sidebar's playbook reviews when a delete of everything partly fails", async () => {
        vi.mocked(deleteAllData).mockRejectedValue(new Error("partial"));
        const runsChanged = vi.fn();
        const unsubscribe = subscribePlaybookRunChanges(runsChanged);
        try {
            render(<PrivacyDataPage />);
            await userEvent.click(screen.getByRole("button", { name: "Delete everything" }));
            await userEvent.click(screen.getByRole("button", { name: "Delete" }));
            await waitFor(() => expect(runsChanged).toHaveBeenCalledOnce());
        } finally {
            unsubscribe();
        }
    });

    it("warns that colleagues lose shared skills when deleting in an organization", async () => {
        workspaceState.workspaceId = "org-1";
        workspaceState.activeOrganization = {
            id: "org-1",
            name: "Acme LLP",
            role: "owner",
        };
        workspaceState.organizations = [workspaceState.activeOrganization];
        vi.mocked(deleteAllSkills).mockResolvedValue(NONE);

        render(<PrivacyDataPage />);
        await userEvent.click(
            screen.getByRole("button", { name: "Delete all skills" }),
        );
        expect(screen.getByText("Delete all skills in Acme LLP?")).toBeVisible();
        expect(
            screen.getByText(/Colleagues lose the ones you shared/),
        ).toBeVisible();
        await userEvent.click(screen.getByRole("button", { name: "Delete" }));

        await waitFor(() =>
            expect(deleteAllSkills).toHaveBeenCalledWith("org-1"),
        );
        // Deleting skills leaves chats alone, so the list is not reloaded.
        expect(chatHistory.loadChats).not.toHaveBeenCalled();
    });
});

describe("privacy-data whole-account actions", () => {
    it("offers one Export everything and one Delete everything, to everyone", () => {
        render(<PrivacyDataPage />);
        expect(screen.getAllByRole("button", { name: "Export everything" })).toHaveLength(1);
        expect(screen.getAllByRole("button", { name: "Delete everything" })).toHaveLength(1);
        expect(screen.queryByRole("button", { name: "Export all data" })).toBeNull();
    });

    it("puts each whole-account action in a card of its own below the feature rows, with an \"all\" button", () => {
        render(<PrivacyDataPage />);
        for (const [name, featureRow, text] of [
            ["Export everything", "Export memory", "Export all"],
            ["Delete everything", "Delete all memory", "Delete all"],
        ] as const) {
            const button = screen.getByRole("button", { name });
            expect(button).toHaveTextContent(text);
            const feature = screen.getByRole("button", { name: featureRow });
            expect(feature.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
            const card = (element: HTMLElement) => element.closest("section > div");
            expect(card(button)).not.toBe(card(feature));
        }
    });

    it("asks the backend for one archive of the workspace and downloads it", async () => {
        mockedStart.mockResolvedValue({ export_id: "everything" });
        mockedStatus.mockResolvedValue({
            status: "done",
            filename: "mike-export-everything-u1.zip",
            parts: [{ part: 1, filename: "mike-export-everything-u1.zip", size_bytes: 10 }],
        });
        mockedDownload.mockResolvedValue({ blob: new Blob(["zip"]), filename: null });
        globalThis.URL.createObjectURL = vi.fn(() => "blob:mock");
        globalThis.URL.revokeObjectURL = vi.fn();
        const clicked: string[] = [];
        const click = vi
            .spyOn(HTMLAnchorElement.prototype, "click")
            .mockImplementation(function (this: HTMLAnchorElement) {
                clicked.push(this.download);
            });

        render(<PrivacyDataPage />);
        await userEvent.click(screen.getByRole("button", { name: "Export everything" }));

        await waitFor(() => expect(mockedDownload).toHaveBeenCalledTimes(1));
        // One request: the backend builds the archive, the browser runs no
        // chain of exports and zips nothing.
        expect(mockedStart).toHaveBeenCalledTimes(1);
        expect(mockedStart).toHaveBeenCalledWith("everything-zip", { workspace: "personal" });
        expect(mockedDownload).toHaveBeenCalledWith("everything", 1);
        expect(clicked).toEqual(["mike-export-everything-u1.zip"]);
        click.mockRestore();
    });

    it("downloads each part of an archive the backend split, one after another", async () => {
        mockedStart.mockResolvedValue({ export_id: "everything" });
        mockedStatus.mockResolvedValue({
            status: "done",
            filename: "a-part-1-of-3.zip",
            parts: [1, 2, 3].map((part) => ({ part, filename: `a-part-${part}-of-3.zip`, size_bytes: null })),
        });
        mockedDownload.mockResolvedValue({ blob: new Blob(["zip"]), filename: null });
        globalThis.URL.createObjectURL = vi.fn(() => "blob:mock");
        globalThis.URL.revokeObjectURL = vi.fn();
        const clicked: string[] = [];
        const click = vi
            .spyOn(HTMLAnchorElement.prototype, "click")
            .mockImplementation(function (this: HTMLAnchorElement) {
                clicked.push(this.download);
            });

        render(<PrivacyDataPage />);
        await userEvent.click(screen.getByRole("button", { name: "Export everything" }));

        await waitFor(() => expect(mockedDownload).toHaveBeenCalledTimes(3));
        expect(mockedDownload.mock.calls.map(([, part]) => part)).toEqual([1, 2, 3]);
        expect(clicked).toEqual(["a-part-1-of-3.zip", "a-part-2-of-3.zip", "a-part-3-of-3.zip"]);
        click.mockRestore();
    });

    it("reports a failed archive build with a retry", async () => {
        mockedStart.mockResolvedValue({ export_id: "everything" });
        mockedStatus.mockResolvedValue({ status: "failed" });

        render(<PrivacyDataPage />);
        await userEvent.click(screen.getByRole("button", { name: "Export everything" }));

        await waitFor(() => expect(mockedStatus).toHaveBeenCalled());
        expect(mockedDownload).not.toHaveBeenCalled();
        await waitFor(() =>
            expect(screen.getByRole("button", { name: "Export everything" })).not.toBeDisabled(),
        );
    });

    it("deletes everything on the backend, in one request, only after the confirmation", async () => {
        vi.mocked(deleteAllData).mockResolvedValue(NOTHING_KEPT);

        render(<PrivacyDataPage />);
        await userEvent.click(screen.getByRole("button", { name: "Delete everything" }));
        expect(await screen.findByText("Delete all data?")).toBeInTheDocument();
        expect(deleteAllData).not.toHaveBeenCalled();

        await userEvent.click(
            screen.getAllByRole("button", { name: "Delete" }).at(-1)!,
        );

        await waitFor(() => expect(deleteAllData).toHaveBeenCalledWith("personal"));
        // No browser-side sequence: the backend runs every step.
        expect(deleteAllProjects).not.toHaveBeenCalled();
        expect(mockedDeleteChats).not.toHaveBeenCalled();
        expect(listLibraryDocumentIds).not.toHaveBeenCalled();
        expect(bulkDeleteLibraryDocuments).not.toHaveBeenCalled();
    });
});
