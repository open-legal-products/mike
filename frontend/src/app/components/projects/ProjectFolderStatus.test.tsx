import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearToasts } from "@mike/ui";
import {
    MikeApiError,
    locateProjectFolder,
    summarizeLocalFolder,
} from "@/app/lib/mikeApi";
import { chooseDesktopFolder } from "@/app/lib/desktopFiles";
import { AppToasts } from "@/app/components/ui/toast";
import { ProjectFolderStatus } from "./ProjectFolderStatus";

vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));
vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    locateProjectFolder: vi.fn(),
    summarizeLocalFolder: vi.fn(),
}));
vi.mock("@/app/lib/desktopFiles", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/desktopFiles")>()),
    chooseDesktopFolder: vi.fn(),
}));

const WAS = "/Volumes/Work/Lease";
const NOW = "/Users/ada/Documents/Lease";

const status = (patch: Record<string, unknown> = {}) => ({
    folder: WAS,
    kind: "existing" as const,
    missing: false,
    documents: 214,
    read: 214,
    unreadable: 0,
    ...patch,
});

const locateButton = () => screen.getByRole("button", { name: "Locate folder" });

describe("ProjectFolderStatus", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clearToasts();
        vi.mocked(chooseDesktopFolder).mockResolvedValue(NOW);
        vi.mocked(locateProjectFolder).mockResolvedValue({ ok: true, folder: NOW });
    });
    afterEach(() => {
        clearToasts();
    });

    it("draws nothing while all is well, or before anything is known", () => {
        const { container, rerender } = render(
            <ProjectFolderStatus projectId="p1" status={null} onChanged={vi.fn()} />,
        );
        expect(container).toBeEmptyDOMElement();

        rerender(
            <ProjectFolderStatus projectId="p1" status={status()} onChanged={vi.fn()} />,
        );
        expect(container).toBeEmptyDOMElement();
    });

    it("counts the documents read so far, in plain text", () => {
        const { rerender, container } = render(
            <ProjectFolderStatus
                projectId="p1"
                status={status({ read: 128 })}
                onChanged={vi.fn()}
            />,
        );

        const line = screen.getByText("Reading documents, 128 of 214");
        expect(line.tagName).toBe("P");
        // A line of text: not a pill, and no spinner beside it.
        expect(line.className).not.toMatch(/rounded|bg-|border/);
        expect(container.querySelector("svg, .animate-spin")).toBeNull();
        expect(screen.queryByRole("button")).toBeNull();

        rerender(
            <ProjectFolderStatus
                projectId="p1"
                status={status({ read: 214 })}
                onChanged={vi.fn()}
            />,
        );
        expect(container).toBeEmptyDOMElement();
    });

    it("says the folder cannot be found, and where it was, with one way on", () => {
        render(
            <ProjectFolderStatus
                projectId="p1"
                // Its documents are still listed: reading is not what is shown.
                status={status({ missing: true, read: 128 })}
                onChanged={vi.fn()}
            />,
        );

        const notice = screen.getByRole("status");
        expect(notice).toHaveTextContent("This project's folder can't be found");
        expect(notice).toHaveTextContent(WAS);
        expect(within(notice).getAllByRole("button")).toEqual([locateButton()]);
        expect(screen.queryByText(/Reading documents/)).toBeNull();
    });

    it("wraps a long path instead of cutting it short", () => {
        const long = `/Volumes/${"A very long folder name ".repeat(8).trim()}/${"x".repeat(40)}`;
        expect(long.length).toBeGreaterThanOrEqual(200);
        render(
            <ProjectFolderStatus
                projectId="p1"
                status={status({ missing: true, folder: long })}
                onChanged={vi.fn()}
            />,
        );

        const path = screen.getByText(long);
        expect(path.closest("[class*='overflow-wrap:anywhere']")).not.toBeNull();
        expect(path.className).not.toMatch(/truncate|line-clamp/);
    });

    it("locates the folder where the person says it is now", async () => {
        const user = userEvent.setup();
        const onChanged = vi.fn(async () => {});
        render(
            <ProjectFolderStatus
                projectId="p1"
                status={status({ missing: true })}
                onChanged={onChanged}
            />,
        );

        await user.click(locateButton());

        await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
        expect(chooseDesktopFolder).toHaveBeenCalledTimes(1);
        expect(locateProjectFolder).toHaveBeenCalledExactlyOnceWith("p1", NOW);
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("does nothing when no folder is picked", async () => {
        vi.mocked(chooseDesktopFolder).mockResolvedValue(null);
        const user = userEvent.setup();
        const onChanged = vi.fn();
        render(
            <ProjectFolderStatus
                projectId="p1"
                status={status({ missing: true })}
                onChanged={onChanged}
            />,
        );

        await user.click(locateButton());

        await waitFor(() => expect(chooseDesktopFolder).toHaveBeenCalled());
        expect(locateProjectFolder).not.toHaveBeenCalled();
        expect(onChanged).not.toHaveBeenCalled();
        expect(locateButton()).toBeEnabled();
    });

    it("says why a folder is refused, with a link to the project it belongs to", async () => {
        vi.mocked(locateProjectFolder).mockRejectedValue(
            new MikeApiError({
                status: 400,
                code: "folder_refused",
                message: "This folder cannot be used for a project.",
            }),
        );
        vi.mocked(summarizeLocalFolder).mockResolvedValue({
            ok: false,
            folder: NOW,
            refusal: {
                reason: "inside_project",
                projectId: "p9",
                projectName: "Smith lease",
            },
        });
        const user = userEvent.setup();
        const onChanged = vi.fn();
        render(
            <>
                <ProjectFolderStatus
                    projectId="p1"
                    status={status({ missing: true })}
                    onChanged={onChanged}
                />
                <AppToasts />
            </>,
        );

        await user.click(locateButton());

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent(
            "This folder is inside the project Smith lease.",
        );
        expect(
            within(alert).getByRole("link", { name: "Smith lease" }),
        ).toHaveAttribute("href", "/projects/p9");
        // Said in the notice, and only there.
        expect(screen.getByRole("status")).toContainElement(alert);
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(summarizeLocalFolder).toHaveBeenCalledWith(NOW);
        expect(onChanged).not.toHaveBeenCalled();
        // Another folder can be tried, and the refusal goes when one works.
        vi.mocked(locateProjectFolder).mockResolvedValue({ ok: true, folder: NOW });
        await user.click(locateButton());
        await waitFor(() => expect(onChanged).toHaveBeenCalled());
        expect(screen.queryByRole("alert")).toBeNull();
    });

    // The drive comes back and goes again, or another project is opened:
    // nothing has been tried there, so nothing is said to be refused.
    it.each([
        [
            "the folder was found and is missing again",
            [
                { id: "p1", missing: false },
                { id: "p1", missing: true },
            ],
        ],
        ["another project's folder is missing", [{ id: "p2", missing: true }]],
    ])("forgets a refusal once %s", async (_, later) => {
        vi.mocked(locateProjectFolder).mockRejectedValue(
            new MikeApiError({
                status: 400,
                code: "folder_refused",
                message: "This folder cannot be used for a project.",
            }),
        );
        vi.mocked(summarizeLocalFolder).mockResolvedValue({
            ok: false,
            folder: NOW,
            refusal: { reason: "inside_project", projectId: "p9", projectName: "Smith lease" },
        });
        const user = userEvent.setup();
        const { rerender } = render(
            <ProjectFolderStatus
                projectId="p1"
                status={status({ missing: true })}
                onChanged={vi.fn()}
            />,
        );
        await user.click(locateButton());
        expect(await screen.findByRole("alert")).toBeVisible();

        for (const { id, missing } of later) {
            rerender(
                <ProjectFolderStatus
                    projectId={id}
                    status={status({ missing })}
                    onChanged={vi.fn()}
                />,
            );
        }

        expect(screen.getByRole("status")).toHaveTextContent(
            "This project's folder can't be found",
        );
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("does not show a refusal that answers after the folder was found and lost again", async () => {
        let refuse: (reason: unknown) => void = () => {};
        vi.mocked(locateProjectFolder).mockReturnValue(
            new Promise((_, reject) => {
                refuse = reject;
            }),
        );
        vi.mocked(summarizeLocalFolder).mockResolvedValue({
            ok: false,
            folder: NOW,
            refusal: { reason: "inside_project", projectId: "p9", projectName: "Smith lease" },
        });
        const user = userEvent.setup();
        const { rerender } = render(
            <ProjectFolderStatus
                projectId="p1"
                status={status({ missing: true })}
                onChanged={vi.fn()}
            />,
        );
        await user.click(locateButton());
        for (const missing of [false, true]) {
            rerender(
                <ProjectFolderStatus
                    projectId="p1"
                    status={status({ missing })}
                    onChanged={vi.fn()}
                />,
            );
        }

        refuse(
            new MikeApiError({
                status: 400,
                code: "folder_refused",
                message: "This folder cannot be used for a project.",
            }),
        );
        await waitFor(() => expect(locateButton()).toBeEnabled());
        expect(summarizeLocalFolder).toHaveBeenCalled();
        expect(screen.queryByRole("alert")).toBeNull();
    });

    // The folder picked is some other folder: none of the project's
    // documents are in it. Said in the notice, and the project stays put.
    it("says so when the folder picked does not hold the project's documents", async () => {
        vi.mocked(locateProjectFolder).mockRejectedValue(
            new MikeApiError({
                status: 400,
                code: "folder_refused",
                message: "This folder does not hold this project's documents.",
                refusal: { reason: "not_this_project" },
            }),
        );
        const user = userEvent.setup();
        const onChanged = vi.fn();
        render(
            <ProjectFolderStatus
                projectId="p1"
                status={status({ missing: true })}
                onChanged={onChanged}
            />,
        );

        await user.click(locateButton());

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "This folder doesn't hold this project's documents.",
        );
        // The answer gave its reason: the folder is not asked about again.
        expect(summarizeLocalFolder).not.toHaveBeenCalled();
        expect(onChanged).not.toHaveBeenCalled();
        expect(locateButton()).toBeEnabled();
    });

    // Matters share file names: a folder known only by names may be another
    // matter's. The person is asked, and nothing is changed until they say.
    describe("a folder known only by the names in it", () => {
        const unsure = () =>
            vi
                .mocked(locateProjectFolder)
                .mockResolvedValueOnce({ ok: false, folder: NOW, reason: "only_names" });
        const shown = (onChanged: () => Promise<void> | void) =>
            render(
                <ProjectFolderStatus
                    projectId="p1"
                    status={status({ missing: true })}
                    onChanged={onChanged}
                />,
            );

        it("is taken once the person says it is the project's", async () => {
            unsure();
            const user = userEvent.setup();
            const onChanged = vi.fn(async () => {});
            shown(onChanged);

            await user.click(locateButton());

            const dialog = await screen.findByRole("dialog", {
                name: "Is this the project's folder?",
            });
            expect(dialog).toHaveTextContent("none could be matched");
            expect(onChanged).not.toHaveBeenCalled();

            await user.click(
                within(dialog).getByRole("button", { name: "Use this folder" }),
            );

            await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
            // The folder already picked, and this time with their word for it.
            expect(chooseDesktopFolder).toHaveBeenCalledTimes(1);
            expect(vi.mocked(locateProjectFolder).mock.calls).toEqual([
                ["p1", NOW],
                ["p1", NOW, true],
            ]);
            expect(screen.queryByRole("dialog")).toBeNull();
        });

        it("is left alone when the person says it is not", async () => {
            unsure();
            const user = userEvent.setup();
            const onChanged = vi.fn();
            shown(onChanged);

            await user.click(locateButton());
            const dialog = await screen.findByRole("dialog");
            await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

            expect(screen.queryByRole("dialog")).toBeNull();
            expect(locateProjectFolder).toHaveBeenCalledTimes(1);
            expect(onChanged).not.toHaveBeenCalled();
            expect(locateButton()).toBeEnabled();
        });

        // Found and lost again while the question was up: it was asked of
        // another time, and is not put to the person now.
        it("is not asked about once the folder has been found since", async () => {
            unsure();
            const user = userEvent.setup();
            const view = shown(vi.fn());

            await user.click(locateButton());
            await screen.findByRole("dialog");

            for (const missing of [false, true]) {
                view.rerender(
                    <ProjectFolderStatus
                        projectId="p1"
                        status={status({ missing })}
                        onChanged={vi.fn()}
                    />,
                );
            }

            expect(screen.queryByRole("dialog")).toBeNull();
        });

        it("reports a failure after their answer, and retries with that answer", async () => {
            unsure();
            vi.mocked(locateProjectFolder).mockRejectedValueOnce(
                new MikeApiError({ status: 500, message: "boom" }),
            );
            const user = userEvent.setup();
            const onChanged = vi.fn(async () => {});
            render(
                <>
                    <ProjectFolderStatus
                        projectId="p1"
                        status={status({ missing: true })}
                        onChanged={onChanged}
                    />
                    <AppToasts />
                </>,
            );

            await user.click(locateButton());
            await user.click(
                await screen.findByRole("button", { name: "Use this folder" }),
            );
            const alert = await screen.findByRole("alert");
            await user.click(within(alert).getByRole("button", { name: "Retry" }));

            await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
            expect(vi.mocked(locateProjectFolder).mock.calls).toEqual([
                ["p1", NOW],
                ["p1", NOW, true],
                ["p1", NOW, true],
            ]);
        });
    });

    it("reports any other failure, and retries with the same folder", async () => {
        vi.mocked(locateProjectFolder).mockRejectedValueOnce(
            new MikeApiError({ status: 500, message: "boom at line 12" }),
        );
        const user = userEvent.setup();
        const onChanged = vi.fn(async () => {});
        render(
            <>
                <ProjectFolderStatus
                    projectId="p1"
                    status={status({ missing: true })}
                    onChanged={onChanged}
                />
                <AppToasts />
            </>,
        );

        await user.click(locateButton());

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent("Couldn't locate this project's folder");
        expect(alert).not.toHaveTextContent("boom");
        expect(summarizeLocalFolder).not.toHaveBeenCalled();

        await user.click(within(alert).getByRole("button", { name: "Retry" }));

        await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
        // The folder already picked, not the picker again.
        expect(chooseDesktopFolder).toHaveBeenCalledTimes(1);
        expect(vi.mocked(locateProjectFolder).mock.calls).toEqual([
            ["p1", NOW],
            ["p1", NOW],
        ]);
    });
});
