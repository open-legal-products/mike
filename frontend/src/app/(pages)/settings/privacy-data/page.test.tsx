import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    deleteAllChats,
    deleteAllData,
    deleteAllLibrary,
    deleteAllMemories,
    deleteAllPlaybooks,
    deleteAllProjects,
    deleteAllSkills,
    deleteAllTabularReviews,
    downloadUserExport,
    getUserExportStatus,
    startUserExport,
} from "@/app/lib/mikeApi";
import PrivacyDataPage from "./page";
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
    startUserExport: vi.fn(),
    getUserExportStatus: vi.fn(),
    downloadUserExport: vi.fn(),
    isMfaRequiredError: () => false,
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
                filename: "mike-account-export-u1.json",
            });
        mockedDownload.mockResolvedValue({
            blob: new Blob(["{}"], { type: "application/json" }),
            filename: "mike-account-export-u1.json",
        });
        // jsdom has no createObjectURL.
        globalThis.URL.createObjectURL = vi.fn(() => "blob:mock");
        globalThis.URL.revokeObjectURL = vi.fn();

        render(<PrivacyDataPage />);
        await userEvent.click(
            screen.getByRole("button", { name: "Export all data" }),
        );

        await waitFor(() =>
            expect(mockedDownload).toHaveBeenCalledWith("job-9"),
        );
        expect(mockedStart).toHaveBeenCalledWith("account", {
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
        mockedDeleteChats.mockResolvedValue();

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

    it("lists every export and deletion, with all data first and last", () => {
        render(<PrivacyDataPage />);

        const exports = screen
            .getAllByRole("button", { name: /^Export / })
            .map((button) => button.getAttribute("aria-label"));
        expect(exports).toEqual([
            "Export all data",
            "Export chats",
            "Export projects",
            "Export library",
            "Export tabular reviews",
            "Export playbooks",
            "Export skills",
            "Export memory",
        ]);
        const deletes = screen
            .getAllByRole("button", { name: /^Delete all / })
            .map((button) => button.getAttribute("aria-label"));
        expect(deletes).toEqual([
            "Delete all chats",
            "Delete all projects",
            "Delete all library files",
            "Delete all tabular reviews",
            "Delete all playbooks",
            "Delete all skills",
            "Delete all memory",
            "Delete all data",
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
            vi.mocked(remove).mockResolvedValue();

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
        vi.mocked(deleteAllData).mockResolvedValue();

        render(<PrivacyDataPage />);
        await userEvent.click(
            screen.getByRole("button", { name: "Delete all data" }),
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

    it("warns that colleagues lose shared skills when deleting in an organization", async () => {
        workspaceState.workspaceId = "org-1";
        workspaceState.activeOrganization = {
            id: "org-1",
            name: "Acme LLP",
            role: "owner",
        };
        workspaceState.organizations = [workspaceState.activeOrganization];
        vi.mocked(deleteAllSkills).mockResolvedValue();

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
