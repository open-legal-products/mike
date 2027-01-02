import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    fireEvent,
    render,
    screen,
    waitFor,
    within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
    MikeApiError,
    createProject,
    getLocalFolders,
    grantProjectAccess,
    summarizeLocalFolder,
} from "@/app/lib/mikeApi";
import { chooseDesktopFolder } from "@/app/lib/desktopFiles";
import { NewProjectModal } from "./NewProjectModal";

// The desktop app (frontend/desktopBuild.ts): every project has a folder on
// the person's computer, and nobody to share it with. Its New project form
// is one step: the project's details, and a new folder or an existing one.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));
vi.mock(
    "@/app/components/sharing",
    () => import("@/app/components/sharing/desktop"),
);

vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    createProject: vi.fn(),
    getLocalFolders: vi.fn(),
    summarizeLocalFolder: vi.fn(),
    grantProjectAccess: vi.fn(),
    addDocumentToProject: vi.fn(),
    uploadProjectDocuments: vi.fn(async () => []),
    setProjectMemoryEnabled: vi.fn(),
}));
vi.mock("@/app/lib/desktopFiles", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/desktopFiles")>()),
    chooseDesktopFolder: vi.fn(),
}));
vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ user: { id: "local-user", email: "you@mike.local" } }),
}));
vi.mock("@/app/contexts/UserProfileContext", () => ({
    useUserProfile: () => ({
        profile: { practiceAreas: ["Property"], projectMemoryDefault: false },
    }),
}));
vi.mock("../shared/FileDirectory", () => ({
    FileDirectory: () => <p>Documents to add</p>,
}));

const PROJECTS = "/Users/ada/Mike/Projects";
const LEASE = "/Users/ada/Documents/Lease 2026";

const CREATED = {
    id: "p1",
    name: "Matter",
    user_id: "local-user",
    cm_number: null,
    practice: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    memory_enabled: false,
};

const summary = (patch: Record<string, unknown> = {}) => ({
    ok: true as const,
    folder: LEASE,
    name: "Lease 2026",
    documents: 214,
    folders: 18,
    otherFiles: 37,
    ...patch,
});

const refusedFolder = (refusal: Record<string, unknown>, folder = LEASE) => ({
    ok: false as const,
    folder,
    refusal,
});

const nameField = () => screen.getByPlaceholderText("Add project name");
const option = (name: "New folder" | "Existing folder") =>
    screen.getByRole("button", { name });
const createButton = () =>
    screen.getByRole("button", { name: "Create project" });
const cmField = () => screen.getByLabelText("CM number");
const memorySwitch = () =>
    screen.getByRole("switch", { name: "Enable project memory" });

function renderForm(props: Partial<Parameters<typeof NewProjectModal>[0]> = {}) {
    const onCreated = vi.fn();
    const onClose = vi.fn();
    render(
        <NewProjectModal
            open
            onClose={onClose}
            onCreated={onCreated}
            {...props}
        />,
    );
    return { onCreated, onClose, user: userEvent.setup({ delay: null }) };
}

describe("NewProjectModal in the desktop app", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(createProject).mockResolvedValue(CREATED as never);
        vi.mocked(getLocalFolders).mockResolvedValue({
            folder: "/Users/ada/Mike",
            library: "/Users/ada/Mike/Library",
            projects: PROJECTS,
            exports: "/Users/ada/Mike/Exports",
        });
        vi.mocked(summarizeLocalFolder).mockResolvedValue(summary() as never);
        vi.mocked(chooseDesktopFolder).mockResolvedValue(LEASE);
    });

    it("is one step: the details and the choice of folder, New folder chosen", async () => {
        renderForm();

        const dialog = screen.getByRole("dialog", { name: "New project" });
        expect(option("New folder")).toHaveAttribute("aria-pressed", "true");
        expect(option("Existing folder")).toHaveAttribute(
            "aria-pressed",
            "false",
        );
        expect(
            within(dialog).getByRole("group", { name: "Files" }),
        ).toContainElement(option("New folder"));
        // The project's own details, in the order they are read: name,
        // files, CM number, practice, memory. Nobody to give access to.
        const labels = ["Project name", "Files", "CM number", "Practice", "Project memory"];
        const shown = labels.map((label) => within(dialog).getByText(label));
        for (let index = 1; index < shown.length; index += 1) {
            expect(
                shown[index - 1].compareDocumentPosition(shown[index]) &
                    Node.DOCUMENT_POSITION_FOLLOWING,
            ).toBeTruthy();
        }
        expect(cmField()).toHaveValue("");
        // Practice and memory start from the person's own settings.
        expect(screen.getByPlaceholderText("Enter practice...")).toHaveValue(
            "Property",
        );
        expect(memorySwitch()).toHaveAttribute("aria-checked", "false");
        expect(within(dialog).queryByText(/access/i)).toBeNull();
        expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
        expect(screen.queryByText("Documents to add")).toBeNull();
        // Nothing to create until there is a name.
        expect(createButton()).toBeDisabled();
        expect(await screen.findByText(PROJECTS)).toBeVisible();
        expect(chooseDesktopFolder).not.toHaveBeenCalled();
    });

    it("shows where the new folder will be, following the name as it is typed", async () => {
        const { user } = renderForm();
        await screen.findByText(PROJECTS);

        await user.type(nameField(), "Lease");
        expect(screen.getByText(`${PROJECTS}/Lease`)).toBeVisible();

        await user.clear(nameField());
        await user.type(nameField(), "Smith / Jones: lease");
        // As the folder will really be named, not as typed.
        expect(
            screen.getByText(`${PROJECTS}/Smith - Jones - lease`),
        ).toBeVisible();
    });

    it("creates the project with a new folder, and hands it over at once", async () => {
        const { user, onCreated, onClose } = renderForm();

        await user.type(nameField(), "  Matter ");
        await user.click(createButton());

        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        // No folder, no organization, no people; practice and memory as
        // the person's settings have them.
        expect(vi.mocked(createProject).mock.calls).toEqual([
            ["Matter", undefined, "Property", undefined, false, undefined, undefined],
        ]);
        expect(grantProjectAccess).not.toHaveBeenCalled();
        expect(onCreated).toHaveBeenCalledWith(
            expect.objectContaining({
                id: "p1",
                is_owner: true,
                access_role: "owner",
                document_count: 0,
            }),
        );
        expect(onClose).toHaveBeenCalledWith();
    });

    it("creates the project with the CM number, practice and memory chosen", async () => {
        const { user, onCreated } = renderForm();

        await user.type(nameField(), "Matter");
        await user.type(cmField(), " 2026-0042 ");
        const practice = screen.getByPlaceholderText("Enter practice...");
        // Typed over what was there: emptied, the field would be "None".
        await user.type(practice, "Shipping", {
            initialSelectionStart: 0,
            initialSelectionEnd: "Property".length,
        });
        await user.click(memorySwitch());
        expect(memorySwitch()).toHaveAttribute("aria-checked", "true");
        expect(screen.getByText("On")).toBeVisible();
        await user.click(createButton());

        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        expect(vi.mocked(createProject).mock.calls).toEqual([
            ["Matter", "2026-0042", "Shipping", undefined, true, undefined, undefined],
        ]);
    });

    it("creates when the form is submitted, as Enter in a field submits it", async () => {
        const { user, onCreated } = renderForm();

        await user.type(nameField(), "Matter");
        // The button that submits this form is in the modal's footer, joined
        // to it by its `form` attribute: a browser's Enter finds it there.
        expect(createButton()).toHaveAttribute("type", "submit");
        expect(createButton()).toHaveAttribute(
            "form",
            nameField().closest("form")?.id,
        );
        fireEvent.submit(nameField().closest("form") as HTMLFormElement);

        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        expect(createProject).toHaveBeenCalledTimes(1);
    });

    it("opens the folder picker for Existing folder, then says what the folder holds", async () => {
        const { user } = renderForm();

        await user.click(option("Existing folder"));

        expect(chooseDesktopFolder).toHaveBeenCalledTimes(1);
        expect(await screen.findByText(LEASE)).toBeVisible();
        expect(summarizeLocalFolder).toHaveBeenCalledWith(LEASE);
        expect(
            await screen.findByText(
                "214 documents in 18 folders. 37 other files will be left out.",
            ),
        ).toBeVisible();
        expect(option("Existing folder")).toHaveAttribute(
            "aria-pressed",
            "true",
        );
        // The name comes from the folder, and can be changed.
        expect(nameField()).toHaveValue("Lease 2026");
        expect(nameField()).toBeEnabled();
        // The new folder's location is not what is shown now.
        expect(screen.queryByText(PROJECTS, { exact: false })).toBeNull();
        expect(createButton()).toBeEnabled();
    });

    it("says a small folder in the singular, with nothing about what is not there", async () => {
        vi.mocked(summarizeLocalFolder).mockResolvedValue(
            summary({ documents: 1, folders: 1, otherFiles: 0 }) as never,
        );
        const { user } = renderForm();

        await user.click(option("Existing folder"));

        expect(await screen.findByText("1 document.")).toBeVisible();
    });

    // The counts say nothing of what a folder that was not looked in holds.
    it("says so when some folders in it could not be read", async () => {
        vi.mocked(summarizeLocalFolder).mockResolvedValue(
            summary({ documents: 12, folders: 3, otherFiles: 0, unread: 2 }) as never,
        );
        const { user } = renderForm();

        await user.click(option("Existing folder"));

        expect(
            await screen.findByText(
                "12 documents in 3 folders. 2 folders could not be read and are left out.",
            ),
        ).toBeVisible();
    });

    it("creates the project from the chosen folder", async () => {
        const { user, onCreated } = renderForm();

        await user.click(option("Existing folder"));
        await screen.findByText(/214 documents/);
        await user.click(createButton());

        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        expect(vi.mocked(createProject).mock.calls).toEqual([
            [
                "Lease 2026",
                undefined,
                "Property",
                undefined,
                false,
                undefined,
                LEASE,
            ],
        ]);
        expect(onCreated).toHaveBeenCalledWith(
            expect.objectContaining({ id: "p1", document_count: 214 }),
        );
    });

    it("returns to New folder when the picker is cancelled and no folder was chosen", async () => {
        vi.mocked(chooseDesktopFolder).mockResolvedValue(null);
        const { user } = renderForm();
        await screen.findByText(PROJECTS);

        await user.click(option("Existing folder"));

        await waitFor(() =>
            expect(option("New folder")).toHaveAttribute(
                "aria-pressed",
                "true",
            ),
        );
        expect(chooseDesktopFolder).toHaveBeenCalledTimes(1);
        expect(summarizeLocalFolder).not.toHaveBeenCalled();
        expect(screen.getByText(PROJECTS)).toBeVisible();
    });

    it("keeps the folder chosen before when a later picker is cancelled", async () => {
        const { user } = renderForm();
        await user.click(option("Existing folder"));
        await screen.findByText(/214 documents/);

        vi.mocked(chooseDesktopFolder).mockResolvedValue(null);
        await user.click(
            screen.getByRole("button", { name: "Change…" }),
        );
        await user.click(option("New folder"));
        await user.click(option("Existing folder"));

        await waitFor(() =>
            expect(chooseDesktopFolder).toHaveBeenCalledTimes(3),
        );
        expect(option("Existing folder")).toHaveAttribute(
            "aria-pressed",
            "true",
        );
        expect(screen.getByText(LEASE)).toBeVisible();
        expect(screen.getByText(/214 documents/)).toBeVisible();
        expect(summarizeLocalFolder).toHaveBeenCalledTimes(1);
    });

    it("offers a different folder, and reads that one", async () => {
        const { user } = renderForm();
        await user.click(option("Existing folder"));
        await screen.findByText(/214 documents/);

        const other = "/Volumes/Work/Sale";
        vi.mocked(chooseDesktopFolder).mockResolvedValue(other);
        vi.mocked(summarizeLocalFolder).mockResolvedValue(
            summary({
                folder: other,
                name: "Sale",
                documents: 3,
                folders: 1,
                otherFiles: 0,
            }) as never,
        );
        await user.click(
            screen.getByRole("button", { name: "Change…" }),
        );

        expect(await screen.findByText(other)).toBeVisible();
        expect(await screen.findByText("3 documents.")).toBeVisible();
        expect(screen.queryByText(LEASE)).toBeNull();
        // Nobody typed the first folder's name, so it follows the folder.
        expect(nameField()).toHaveValue("Sale");
    });

    it("does not replace a name the person typed with the folder's", async () => {
        const { user } = renderForm();

        await user.type(nameField(), "Smith lease");
        await user.click(option("Existing folder"));
        await screen.findByText(/214 documents/);

        expect(nameField()).toHaveValue("Smith lease");
        await user.click(createButton());
        await waitFor(() => expect(createProject).toHaveBeenCalled());
        expect(vi.mocked(createProject).mock.calls[0][0]).toBe("Smith lease");
        expect(vi.mocked(createProject).mock.calls[0][6]).toBe(LEASE);
    });

    it.each([
        [
            "home",
            "Your home folder can't be a project. Choose a folder inside it.",
        ],
        ["disk", "A whole disk can't be a project. Choose a folder on it."],
        ["system", "This folder belongs to the system or to an app."],
        [
            "mike_folder",
            "This is the Mike folder, where Mike keeps its own projects.",
        ],
        ["not_found", "This folder can't be found."],
    ])(
        "refuses a folder that cannot be a project (%s), and says why",
        async (reason, sentence) => {
            vi.mocked(summarizeLocalFolder).mockResolvedValue(
                refusedFolder({ reason }) as never,
            );
            const { user } = renderForm();

            await user.type(nameField(), "Matter");
            await user.click(option("Existing folder"));

            expect(await screen.findByRole("alert")).toHaveTextContent(
                sentence,
            );
            expect(screen.getByText(LEASE)).toBeVisible();
            expect(createButton()).toBeDisabled();
            // Another folder can still be chosen.
            expect(
                screen.getByRole("button", {
                    name: "Change…",
                }),
            ).toBeEnabled();
            expect(createProject).not.toHaveBeenCalled();
        },
    );

    it.each([
        ["inside_project", "This folder is inside the project Smith lease."],
        ["contains_project", "This folder contains the project Smith lease."],
    ])(
        "refuses a folder that is part of another project (%s), with a link to it",
        async (reason, sentence) => {
            vi.mocked(summarizeLocalFolder).mockResolvedValue(
                refusedFolder({
                    reason,
                    projectId: "p9",
                    projectName: "Smith lease",
                }) as never,
            );
            const { user } = renderForm();

            await user.click(option("Existing folder"));

            const alert = await screen.findByRole("alert");
            expect(alert).toHaveTextContent(sentence);
            expect(
                within(alert).getByRole("link", { name: "Smith lease" }),
            ).toHaveAttribute("href", "/projects/p9");
            expect(createButton()).toBeDisabled();
        },
    );

    it("says the same when the folder is refused only as the project is made", async () => {
        const { user, onCreated } = renderForm();
        await user.click(option("Existing folder"));
        await screen.findByText(/214 documents/);

        // Another project took the folder since it was read.
        vi.mocked(createProject).mockRejectedValue(
            new MikeApiError({
                status: 400,
                code: "folder_refused",
                message: "This folder cannot be used for a project.",
            }),
        );
        vi.mocked(summarizeLocalFolder).mockResolvedValue(
            refusedFolder({
                reason: "inside_project",
                projectId: "p9",
                projectName: "Smith lease",
            }) as never,
        );
        await user.click(createButton());

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent(
            "This folder is inside the project Smith lease.",
        );
        expect(
            within(alert).getByRole("link", { name: "Smith lease" }),
        ).toHaveAttribute("href", "/projects/p9");
        expect(screen.queryByText(/214 documents/)).toBeNull();
        expect(createButton()).toBeDisabled();
        expect(onCreated).not.toHaveBeenCalled();
    });

    it("says a failure to create in the form, and can be tried again", async () => {
        vi.mocked(createProject).mockRejectedValueOnce(
            new MikeApiError({
                status: 400,
                message: "A project needs a name.",
            }),
        );
        const { user, onCreated, onClose } = renderForm();

        await user.type(nameField(), "Matter");
        await user.click(createButton());

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "A project needs a name.",
        );
        expect(onCreated).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();

        await user.click(createButton());
        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("says so when the folder cannot be read, and does not create from it", async () => {
        vi.mocked(summarizeLocalFolder).mockRejectedValue(
            new MikeApiError({ status: 500, message: "boom at line 12" }),
        );
        const { user } = renderForm();

        await user.type(nameField(), "Matter");
        await user.click(option("Existing folder"));

        const alert = await screen.findByRole("alert");
        // Never the server's own words for a failure of its own.
        expect(alert).not.toHaveTextContent("boom");
        expect(alert.textContent?.length).toBeGreaterThan(0);
        expect(createButton()).toBeDisabled();
    });

    it("opens with a folder already chosen, without asking for one", async () => {
        renderForm({ initialFolder: LEASE });

        expect(option("Existing folder")).toHaveAttribute(
            "aria-pressed",
            "true",
        );
        expect(screen.getByText(LEASE)).toBeVisible();
        expect(await screen.findByText(/214 documents/)).toBeVisible();
        expect(nameField()).toHaveValue("Lease 2026");
        expect(chooseDesktopFolder).not.toHaveBeenCalled();
        expect(summarizeLocalFolder).toHaveBeenCalledWith(LEASE);
    });

    it("wraps a long path instead of cutting it short", async () => {
        const long = `/Users/ada/${"Very long folder name ".repeat(9).trim()}/${"x".repeat(60)}`;
        expect(long.length).toBeGreaterThanOrEqual(200);
        vi.mocked(summarizeLocalFolder).mockResolvedValue(
            summary({ folder: long }) as never,
        );
        vi.mocked(getLocalFolders).mockResolvedValue({
            folder: long,
            library: `${long}/Library`,
            projects: `${long}/Projects`,
            exports: `${long}/Exports`,
        });
        const { user } = renderForm({ initialFolder: long });

        // Whole, and free to break anywhere: no ellipsis, nothing clipped.
        const chosen = await screen.findByText(long);
        expect(chosen).toHaveClass("[overflow-wrap:anywhere]");
        expect(chosen.className).not.toMatch(/truncate|overflow-hidden|line-clamp/);
        // Its card lets the button drop below when the path needs the room.
        expect(chosen.parentElement?.parentElement?.className).toContain(
            "flex-wrap",
        );

        await user.click(option("New folder"));
        const location = (
            await screen.findByText(`${long}/Projects/Lease 2026`)
        ).closest("p");
        expect(location).toHaveClass("[overflow-wrap:anywhere]");
        expect(location?.className).not.toMatch(/truncate|overflow-hidden|line-clamp/);
        expect(location?.parentElement?.className).toContain("flex-wrap");
    });

    it("cannot be left while the project is being made", async () => {
        let finish!: (project: unknown) => void;
        vi.mocked(createProject).mockReturnValue(
            new Promise((resolve) => {
                finish = resolve;
            }) as never,
        );
        const { user, onClose, onCreated } = renderForm();

        await user.type(nameField(), "Matter");
        await user.click(createButton());

        expect(
            screen.getByRole("button", { name: "Creating…" }),
        ).toBeDisabled();
        expect(cmField()).toBeDisabled();
        expect(memorySwitch()).toBeDisabled();
        await user.click(screen.getByRole("button", { name: "Close" }));
        await user.keyboard("{Escape}");
        expect(onClose).not.toHaveBeenCalled();

        finish(CREATED);
        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("draws nothing while closed, and starts afresh each time it opens", async () => {
        const user = userEvent.setup({ delay: null });
        const { rerender } = render(
            <NewProjectModal open onClose={vi.fn()} onCreated={vi.fn()} />,
        );
        await user.type(nameField(), "Matter");

        rerender(
            <NewProjectModal open={false} onClose={vi.fn()} onCreated={vi.fn()} />,
        );
        expect(screen.queryByRole("dialog")).toBeNull();

        rerender(<NewProjectModal open onClose={vi.fn()} onCreated={vi.fn()} />);
        expect(nameField()).toHaveValue("");
        expect(option("New folder")).toHaveAttribute("aria-pressed", "true");
    });
});
