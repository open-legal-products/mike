import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearToasts } from "@mike/ui";
import {
    MikeApiError,
    getDocument,
    resolveDocumentEdit,
    saveDocumentEditsAsCopy,
} from "@/app/lib/mikeApi";
import { AppToasts } from "@/app/components/ui/toast";
import type { EditAnnotation } from "../shared/types";
import { EditCard } from "./EditCard";
import { editConflictCode } from "./editConflict";
import { resolveEdit } from "./editResolution";
import { EditCardsSection } from "./message/EditCardsSection";

// Desktop: accepting an edit writes it into the person's own file. When that
// file was changed in another program, or is open in one, the accept is
// refused and the person is asked what to do instead.
vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    getDocument: vi.fn(),
    resolveDocumentEdit: vi.fn(),
    saveDocumentEditsAsCopy: vi.fn(),
}));

const refusal = (code: string) =>
    new MikeApiError({
        status: 409,
        code,
        message: "The file changed on disk.",
    });

const edit = (n: number, documentId = "document-1"): EditAnnotation => ({
    edit_id: `edit-${n}`,
    document_id: documentId,
    version_id: "version-1",
    change_id: `change-${n}`,
    deleted_text: `old text ${n}`,
    inserted_text: `new text ${n}`,
    status: "pending",
});

const accepted = {
    status: "accepted" as const,
    version_id: "version-2",
    download_url: null,
};

function handlers() {
    return {
        onResolveStart: vi.fn(),
        onResolved: vi.fn(),
        onError: vi.fn(),
        onViewClick: vi.fn(),
    };
}

function renderCard(props: ReturnType<typeof handlers>) {
    render(
        <>
            <EditCard annotation={edit(1)} {...props} />
            <AppToasts />
        </>,
    );
    return userEvent.setup();
}

/**
 * The section as a message draws it: a change that is decided is no longer
 * among the pending ones.
 */
function Section({
    all,
    props,
}: {
    all: EditAnnotation[];
    props: ReturnType<typeof handlers>;
}) {
    const [decided, setDecided] = useState<string[]>([]);
    const pending = all.filter((a) => !decided.includes(a.edit_id));
    return (
        <EditCardsSection
            pending={pending.map((annotation) => ({
                annotation,
                filename:
                    annotation.document_id === "document-1"
                        ? "Lease.docx"
                        : "Sale.docx",
            }))}
            filenameByDocId={new Map([["document-1", "Lease.docx"]])}
            cards={all.map((annotation) => (
                <div key={annotation.edit_id}>{annotation.inserted_text}</div>
            ))}
            resolvedCount={decided.length}
            {...props}
            onResolved={(args) => {
                props.onResolved(args);
                setDecided((prev) => [...prev, args.editId]);
            }}
        />
    );
}

function renderSection(
    props: ReturnType<typeof handlers>,
    all = [edit(1), edit(2), edit(3)],
) {
    render(
        <>
            <Section all={all} props={props} />
            <AppToasts />
        </>,
    );
    return userEvent.setup();
}

const notice = () => screen.findByRole("alert");
const buttonsOf = (element: HTMLElement) =>
    within(element)
        .getAllByRole("button")
        .map((button) => button.textContent)
        .filter(Boolean);

describe("an accept the document's own file stands in the way of", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        clearToasts();
        vi.mocked(getDocument).mockResolvedValue({
            id: "document-1",
            filename: "Lease.docx",
        } as never);
        vi.mocked(saveDocumentEditsAsCopy).mockResolvedValue({
            filename: "Lease (Mike's edits).docx",
            // Every change proposed to the lease is in the copy.
            accepted_edit_ids: ["edit-1", "edit-2", "edit-3"],
            // So the proposal is gone, and the file is the document again.
            version_id: "version-file",
            download_url: "/documents/document-1/download?file",
        });
        vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => {
        clearToasts();
        vi.restoreAllMocks();
    });

    it("knows the two refusals from every other failure", () => {
        expect(editConflictCode(refusal("file_changed_on_disk"))).toBe(
            "file_changed_on_disk",
        );
        expect(editConflictCode(refusal("file_in_use"))).toBe("file_in_use");
        expect(editConflictCode(refusal("version_conflict"))).toBeNull();
        expect(editConflictCode(new Error("offline"))).toBeNull();
        expect(editConflictCode(null)).toBeNull();
    });

    describe("the file changed outside Mike", () => {
        beforeEach(() => {
            vi.mocked(resolveDocumentEdit).mockRejectedValue(
                refusal("file_changed_on_disk"),
            );
        });

        it("asks what to do instead of reporting a failed save", async () => {
            const props = handlers();
            const user = renderCard(props);

            await user.click(screen.getByRole("button", { name: "Accept" }));

            const alert = await notice();
            expect(alert).toHaveTextContent("This document changed outside Mike");
            expect(alert).toHaveTextContent(
                "Lease.docx was edited in another app after this change was proposed, so Mike has not changed it.",
            );
            // Never the server's sentence, nor the usual "couldn't save".
            expect(alert).not.toHaveTextContent("The file changed on disk.");
            expect(buttonsOf(alert)).toEqual([
                "Save as a copy",
                "Review the changes",
            ]);
            // The screen that asked is told only that the accept is over.
            expect(props.onError).toHaveBeenCalledExactlyOnceWith({
                editId: "edit-1",
                documentId: "document-1",
                versionId: "version-1",
                message: "",
            });
            expect(console.error).not.toHaveBeenCalled();
            // Nothing was changed, and the edit is still to be decided.
            expect(props.onResolved).not.toHaveBeenCalled();
            expect(saveDocumentEditsAsCopy).not.toHaveBeenCalled();
            expect(screen.getByRole("button", { name: "Accept" })).toBeEnabled();
            expect(screen.getAllByRole("alert")).toHaveLength(1);
        });

        it("keeps the proposal as a copy, names the new file, and settles the edit", async () => {
            const props = handlers();
            const user = renderCard(props);
            await user.click(screen.getByRole("button", { name: "Accept" }));

            await user.click(
                within(await notice()).getByRole("button", {
                    name: "Save as a copy",
                }),
            );

            await waitFor(() =>
                expect(saveDocumentEditsAsCopy).toHaveBeenCalledExactlyOnceWith(
                    "document-1",
                ),
            );
            const saved = await screen.findByText("Saved as a copy");
            expect(saved.closest("[data-tone='success']")).toHaveTextContent(
                "Lease (Mike's edits).docx",
            );
            // The proposal is closed: its change went into the copy. What
            // named the proposal is told what the document shows instead.
            expect(props.onResolved).toHaveBeenCalledExactlyOnceWith({
                editId: "edit-1",
                documentId: "document-1",
                status: "accepted",
                versionId: "version-file",
                downloadUrl: "/documents/document-1/download?file",
            });
            expect(screen.queryByRole("alert")).toBeNull();
            // The original was never accepted into.
            expect(resolveDocumentEdit).toHaveBeenCalledTimes(1);
        });

        it("opens the document to review, and changes nothing", async () => {
            const props = handlers();
            const user = renderCard(props);
            await user.click(screen.getByRole("button", { name: "Accept" }));

            await user.click(
                within(await notice()).getByRole("button", {
                    name: "Review the changes",
                }),
            );

            // The way the card's own View opens it.
            expect(props.onViewClick).toHaveBeenCalledExactlyOnceWith(edit(1));
            expect(screen.queryByRole("alert")).toBeNull();
            expect(saveDocumentEditsAsCopy).not.toHaveBeenCalled();
            expect(props.onResolved).not.toHaveBeenCalled();
            expect(screen.getByRole("button", { name: "Accept" })).toBeEnabled();
        });

        it("says so when the copy could not be saved, and can try again", async () => {
            vi.mocked(saveDocumentEditsAsCopy).mockRejectedValueOnce(
                new MikeApiError({ status: 500, message: "boom at line 12" }),
            );
            const props = handlers();
            const user = renderCard(props);
            await user.click(screen.getByRole("button", { name: "Accept" }));
            await user.click(
                within(await notice()).getByRole("button", {
                    name: "Save as a copy",
                }),
            );

            const failed = await screen.findByText("Couldn't save a copy");
            const alert = failed.closest("[role='alert']") as HTMLElement;
            expect(alert).not.toHaveTextContent("boom");
            expect(props.onResolved).not.toHaveBeenCalled();

            await user.click(within(alert).getByRole("button", { name: "Retry" }));

            await screen.findByText("Saved as a copy");
            expect(saveDocumentEditsAsCopy).toHaveBeenCalledTimes(2);
            expect(props.onResolved).toHaveBeenCalledTimes(1);
        });

        it("speaks of the document without its name when the name cannot be had", async () => {
            vi.mocked(getDocument).mockRejectedValue(new Error("offline"));
            const user = renderCard(handlers());

            await user.click(screen.getByRole("button", { name: "Accept" }));

            expect(await notice()).toHaveTextContent(
                "It was edited in another app after this change was proposed, so Mike has not changed it.",
            );
        });

        it("asks the same way wherever the accept was made", async () => {
            // The document panel's own Accept goes through resolveEdit too,
            // with the document already open: there is nothing to open.
            const props = handlers();
            render(<AppToasts />);
            const user = userEvent.setup();

            expect(
                await resolveEdit(edit(1), "accept", props, {
                    filename: "Lease.docx",
                }),
            ).toBeNull();

            const alert = await notice();
            expect(alert).toHaveTextContent("Lease.docx was edited in another app");
            expect(getDocument).not.toHaveBeenCalled();
            await user.click(
                within(alert).getByRole("button", { name: "Review the changes" }),
            );
            expect(screen.queryByRole("alert")).toBeNull();
            expect(props.onResolved).not.toHaveBeenCalled();
        });
    });

    describe("the file is open in another program", () => {
        beforeEach(() => {
            vi.mocked(resolveDocumentEdit).mockRejectedValue(
                refusal("file_in_use"),
            );
        });

        it("asks to close it, and keeps the edit waiting", async () => {
            const props = handlers();
            const user = renderCard(props);

            await user.click(screen.getByRole("button", { name: "Accept" }));

            const alert = await notice();
            expect(alert).toHaveTextContent("This document is open in another app");
            expect(alert).toHaveTextContent(
                "Close Lease.docx in the other app, then accept again.",
            );
            expect(buttonsOf(alert)).toEqual(["Save as a copy", "OK"]);
            expect(props.onError).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ editId: "edit-1", message: "" }),
            );

            await user.click(within(alert).getByRole("button", { name: "OK" }));

            expect(screen.queryByRole("alert")).toBeNull();
            expect(props.onResolved).not.toHaveBeenCalled();
            expect(props.onViewClick).not.toHaveBeenCalled();
            expect(saveDocumentEditsAsCopy).not.toHaveBeenCalled();

            // Closed in the other program, the same Accept goes through.
            vi.mocked(resolveDocumentEdit).mockResolvedValue(accepted as never);
            await user.click(screen.getByRole("button", { name: "Accept" }));
            await waitFor(() =>
                expect(props.onResolved).toHaveBeenCalledExactlyOnceWith(
                    expect.objectContaining({
                        editId: "edit-1",
                        status: "accepted",
                        versionId: "version-2",
                    }),
                ),
            );
        });

        it("offers the copy as well", async () => {
            const props = handlers();
            const user = renderCard(props);
            await user.click(screen.getByRole("button", { name: "Accept" }));

            await user.click(
                within(await notice()).getByRole("button", {
                    name: "Save as a copy",
                }),
            );

            await screen.findByText("Saved as a copy");
            expect(saveDocumentEditsAsCopy).toHaveBeenCalledExactlyOnceWith(
                "document-1",
            );
            expect(props.onResolved).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ editId: "edit-1", status: "accepted" }),
            );
        });
    });

    describe("Accept all", () => {
        it("stops at the first refusal and asks once", async () => {
            vi.mocked(resolveDocumentEdit)
                .mockResolvedValueOnce(accepted as never)
                .mockRejectedValue(refusal("file_changed_on_disk"));
            const props = handlers();
            const user = renderSection(props);

            await user.click(screen.getByRole("button", { name: "Accept all" }));

            const alert = await notice();
            expect(alert).toHaveTextContent(
                "Lease.docx was edited in another app after this change was proposed, so Mike has not changed it.",
            );
            // The first went through; the second was refused; the third was
            // not sent to be refused the same way.
            expect(
                vi.mocked(resolveDocumentEdit).mock.calls.map(([, id]) => id),
            ).toEqual(["edit-1", "edit-2"]);
            expect(screen.getAllByRole("alert")).toHaveLength(1);
            expect(props.onResolved).toHaveBeenCalledTimes(1);
            expect(props.onError).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ editId: "edit-2", message: "" }),
            );
            // The name was the section's to give.
            expect(getDocument).not.toHaveBeenCalled();
            await waitFor(() =>
                expect(
                    screen.getByRole("button", { name: "Accept all" }),
                ).toBeEnabled(),
            );
        });

        it("settles every change still pending on the document when the copy is saved", async () => {
            vi.mocked(resolveDocumentEdit)
                .mockResolvedValueOnce(accepted as never)
                .mockRejectedValue(refusal("file_changed_on_disk"));
            const props = handlers();
            // The last change is to another document, which no copy touches.
            const user = renderSection(props, [
                edit(1),
                edit(2),
                edit(3),
                edit(4, "document-2"),
            ]);
            await user.click(screen.getByRole("button", { name: "Accept all" }));

            await user.click(
                within(await notice()).getByRole("button", {
                    name: "Save as a copy",
                }),
            );

            await screen.findByText("Saved as a copy");
            expect(
                props.onResolved.mock.calls.map(([args]) => [
                    args.editId,
                    args.status,
                    args.versionId,
                ]),
            ).toEqual([
                // Accepted into the original before the refusal.
                ["edit-1", "accepted", "version-2"],
                // In the copy: what the document shows now.
                ["edit-2", "accepted", "version-file"],
                ["edit-3", "accepted", "version-file"],
            ]);
        });

        // A change proposed while the copy was being written is not in it.
        // Its card stays to be decided, here and on every other screen.
        it("settles only the changes the copy says it holds", async () => {
            vi.mocked(resolveDocumentEdit).mockRejectedValue(
                refusal("file_changed_on_disk"),
            );
            vi.mocked(saveDocumentEditsAsCopy).mockResolvedValue({
                filename: "Lease (Mike's edits).docx",
                accepted_edit_ids: ["edit-1", "edit-5"],
                // A change is still to be decided: the proposal is still shown.
                version_id: "version-proposal",
                download_url: "/documents/document-1/download?proposal",
            });
            const props = handlers();
            const elsewhere = handlers();
            const user = renderSection(props, [edit(1), edit(2)]);
            render(
                <EditCardsSection
                    pending={[edit(5), edit(6)].map((annotation) => ({
                        annotation,
                        filename: "Lease.docx",
                    }))}
                    filenameByDocId={new Map([["document-1", "Lease.docx"]])}
                    cards={[<div key="five">Fifth</div>, <div key="six">Sixth</div>]}
                    resolvedCount={0}
                    {...elsewhere}
                />,
            );
            await user.click(
                screen.getAllByRole("button", { name: "Accept all" })[0],
            );
            await user.click(
                within(await notice()).getByRole("button", {
                    name: "Save as a copy",
                }),
            );

            await screen.findByText("Saved as a copy");
            expect(props.onResolved.mock.calls.map(([args]) => args.editId)).toEqual([
                "edit-1",
            ]);
            // A screen that did not ask is told the same, version included.
            expect(elsewhere.onResolved.mock.calls.map(([args]) => args)).toEqual([
                {
                    editId: "edit-5",
                    documentId: "document-1",
                    status: "accepted",
                    versionId: "version-proposal",
                    downloadUrl: "/documents/document-1/download?proposal",
                },
            ]);
        });

        // The proposal was replaced while the copy was written: nothing was
        // saved, so nothing is settled, and it is said the usual way.
        it("settles nothing when the document changed while the copy was written", async () => {
            vi.mocked(resolveDocumentEdit).mockRejectedValue(
                refusal("file_changed_on_disk"),
            );
            vi.mocked(saveDocumentEditsAsCopy).mockRejectedValue(
                new MikeApiError({
                    status: 409,
                    message:
                        "This document changed. Reopen the latest version and try again.",
                }),
            );
            const props = handlers();
            const user = renderCard(props);
            await user.click(screen.getByRole("button", { name: "Accept" }));
            await user.click(
                within(await notice()).getByRole("button", {
                    name: "Save as a copy",
                }),
            );

            const failed = await screen.findByText("Couldn't save a copy");
            expect(failed.closest("[role='alert']")).not.toBeNull();
            expect(screen.queryByText("Saved as a copy")).toBeNull();
            expect(props.onResolved).not.toHaveBeenCalled();
        });

        it("opens the refused change's document to review", async () => {
            vi.mocked(resolveDocumentEdit).mockRejectedValue(
                refusal("file_changed_on_disk"),
            );
            const props = handlers();
            const user = renderSection(props);
            await user.click(screen.getByRole("button", { name: "Accept all" }));

            await user.click(
                within(await notice()).getByRole("button", {
                    name: "Review the changes",
                }),
            );

            expect(props.onViewClick).toHaveBeenCalledExactlyOnceWith(
                edit(1),
                "Lease.docx",
            );
            expect(props.onResolved).not.toHaveBeenCalled();
        });

        it("settles a section's cards when the copy was asked for from somewhere else", async () => {
            // One card of several is accepted on its own and refused: the
            // copy takes in the section's other changes to that document.
            vi.mocked(resolveDocumentEdit).mockRejectedValue(
                refusal("file_changed_on_disk"),
            );
            const section = handlers();
            const single = handlers();
            render(
                <>
                    <EditCardsSection
                        pending={[edit(1), edit(2), edit(4, "document-2")].map(
                            (annotation) => ({
                                annotation,
                                filename: "Lease.docx",
                            }),
                        )}
                        filenameByDocId={new Map([["document-1", "Lease.docx"]])}
                        cards={[
                            <EditCard key="one" annotation={edit(1)} {...single} />,
                            <div key="two">Second change</div>,
                        ]}
                        resolvedCount={0}
                        {...section}
                    />
                    <AppToasts />
                </>,
            );
            const user = userEvent.setup();

            await user.click(screen.getByRole("button", { name: "Accept" }));
            await user.click(
                within(await notice()).getByRole("button", {
                    name: "Save as a copy",
                }),
            );

            await screen.findByText("Saved as a copy");
            expect(single.onResolved).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ editId: "edit-1", status: "accepted" }),
            );
            // The card that asked was told by its own handler; the section
            // tells the rest of that document's, and no other document's.
            expect(
                section.onResolved.mock.calls.map(([args]) => args.editId),
            ).toEqual(["edit-2"]);
        });
    });

    describe("every other failure stays as it was", () => {
        it("reports a failed accept the usual way", async () => {
            vi.mocked(resolveDocumentEdit).mockRejectedValue(
                new MikeApiError({ status: 500, message: "boom" }),
            );
            const props = handlers();
            const user = renderCard(props);

            await user.click(screen.getByRole("button", { name: "Accept" }));

            await waitFor(() =>
                expect(props.onError).toHaveBeenCalledExactlyOnceWith({
                    editId: "edit-1",
                    documentId: "document-1",
                    versionId: "version-1",
                    message: "Couldn't save accept — reverted.",
                }),
            );
            expect(screen.queryByRole("alert")).toBeNull();
            expect(console.error).toHaveBeenCalled();
        });

        it("reports a failed reject the usual way, whatever its code", async () => {
            vi.mocked(resolveDocumentEdit).mockRejectedValue(
                refusal("file_in_use"),
            );
            const props = handlers();
            const user = renderCard(props);

            await user.click(screen.getByRole("button", { name: "Reject" }));

            await waitFor(() =>
                expect(props.onError).toHaveBeenCalledExactlyOnceWith(
                    expect.objectContaining({
                        message: "Couldn't save reject — reverted.",
                    }),
                ),
            );
            expect(screen.queryByRole("alert")).toBeNull();
        });

        it("carries on past an ordinary failure in Accept all", async () => {
            vi.mocked(resolveDocumentEdit)
                .mockRejectedValueOnce(new Error("boom"))
                .mockResolvedValue(accepted as never);
            const props = handlers();
            const user = renderSection(props);

            await user.click(screen.getByRole("button", { name: "Accept all" }));

            await waitFor(() =>
                expect(resolveDocumentEdit).toHaveBeenCalledTimes(3),
            );
            expect(props.onError).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({
                    editId: "edit-1",
                    message: "Couldn't save one or more accepts.",
                }),
            );
            await waitFor(() => expect(props.onResolved).toHaveBeenCalledTimes(2));
            expect(screen.queryByRole("alert")).toBeNull();
        });
    });
});
