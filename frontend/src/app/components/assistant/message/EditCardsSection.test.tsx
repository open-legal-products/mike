import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EditCardsSection } from "./EditCardsSection";
import { announceDocRevisionsResolved } from "@/app/lib/docxLiveEdit";

const { resolveDocumentEdit } = vi.hoisted(() => ({
    resolveDocumentEdit: vi.fn(),
}));

vi.mock("@/app/lib/mikeApi", () => ({ resolveDocumentEdit }));

const annotation = {
    edit_id: "edit-1",
    document_id: "document-1",
    version_id: "version-1",
    change_id: "change-1",
    deleted_text: "old text",
    inserted_text: "new text",
    status: "pending" as const,
};

describe("EditCardsSection", () => {
    beforeEach(() => {
        resolveDocumentEdit.mockReset();
    });

    it("offers only Accept all and Reject all in the bulk actions; each card has its own View", () => {
        render(
            <EditCardsSection
                pending={[{ annotation, filename: "agreement.docx" }]}
                filenameByDocId={
                    new Map([["document-1", "agreement.docx"]])
                }
                cards={[
                    <div key="one">First change</div>,
                    <div key="two">Second change</div>,
                ]}
                resolvedCount={0}
            />,
        );

        expect(
            screen
                .getByRole("group", { name: "Tracked change actions" })
                .querySelectorAll("button"),
        ).toHaveLength(2);
        expect(screen.getByRole("button", { name: "Accept all" })).toBeVisible();
        expect(screen.getByRole("button", { name: "Reject all" })).toBeVisible();
        expect(screen.queryByRole("button", { name: "View" })).toBeNull();
    });

    it.each([
        ["accept", "Accept all", "Accepting all..."],
        ["reject", "Reject all", "Rejecting all..."],
    ] as const)(
        "shows the %s-all action while the bulk request is pending",
        async (verb, idleLabel, busyLabel) => {
            let finish!: (value: unknown) => void;
            resolveDocumentEdit.mockReturnValueOnce(
                new Promise((resolve) => {
                    finish = resolve;
                }),
            );
            const onResolved = vi.fn();

            render(
                <EditCardsSection
                    pending={[{ annotation, filename: "agreement.docx" }]}
                    filenameByDocId={
                        new Map([["document-1", "agreement.docx"]])
                    }
                    cards={[
                        <div key="one">First change</div>,
                        <div key="two">Second change</div>,
                    ]}
                    resolvedCount={0}
                    onResolved={onResolved}
                />,
            );

            fireEvent.click(
                screen.getByRole("button", { name: idleLabel }),
            );
            expect(
                screen.getByRole("button", { name: busyLabel }),
            ).toBeDisabled();
            expect(
                screen.getByRole("button", {
                    name: verb === "accept" ? "Reject all" : "Accept all",
                }),
            ).toBeDisabled();

            finish({
                status: verb === "accept" ? "accepted" : "rejected",
                version_id: "version-2",
                download_url: null,
            });

            await waitFor(() => expect(onResolved).toHaveBeenCalledOnce());
            expect(
                screen.getByRole("button", { name: idleLabel }),
            ).toBeEnabled();
        },
    );

    describe("a change the reader decides in the document itself", () => {
        const insertion = {
            ...annotation,
            edit_id: "edit-2",
            op: "insert_paragraph" as const,
            deleted_text: "",
            ins_w_id: "4",
            w_ids: ["4", "3"],
        };
        const section = (
            handlers: Partial<Parameters<typeof EditCardsSection>[0]> = {},
            key = "section",
        ) => (
            <EditCardsSection
                key={key}
                pending={[
                    { annotation: { ...annotation, del_w_id: "7", ins_w_id: "8" }, filename: "agreement.docx" },
                    { annotation: insertion, filename: "agreement.docx" },
                ]}
                filenameByDocId={new Map([["document-1", "agreement.docx"]])}
                cards={[<div key="one">First change</div>]}
                resolvedCount={0}
                {...handlers}
            />
        );
        beforeEach(() => {
            resolveDocumentEdit.mockResolvedValue({
                status: "rejected",
                version_id: "version-1",
                download_url: null,
            });
        });

        it("records the decision on the card that carries any of the decided revisions", async () => {
            const onResolved = vi.fn();
            render(section({ onResolved }));

            // The words of the added paragraph: not the id its card leads with.
            announceDocRevisionsResolved({ documentId: "document-1", ids: ["3"], verb: "reject" });

            await waitFor(() => expect(onResolved).toHaveBeenCalledOnce());
            expect(resolveDocumentEdit.mock.calls).toEqual([["document-1", "edit-2", "reject"]]);
            expect(onResolved).toHaveBeenCalledWith(
                expect.objectContaining({ editId: "edit-2", status: "rejected" }),
            );
        });

        it("leaves the cards alone for another document or other revisions", async () => {
            render(section());

            announceDocRevisionsResolved({ documentId: "document-2", ids: ["3"], verb: "accept" });
            announceDocRevisionsResolved({ documentId: "document-1", ids: ["99"], verb: "accept" });
            await Promise.resolve();

            expect(resolveDocumentEdit).not.toHaveBeenCalled();
        });

        it("records it for an answer with a single change, which has no bulk actions", async () => {
            const onResolved = vi.fn();
            render(
                <EditCardsSection
                    pending={[{ annotation: insertion, filename: "agreement.docx" }]}
                    filenameByDocId={new Map([["document-1", "agreement.docx"]])}
                    cards={[<div key="one">Only change</div>]}
                    resolvedCount={0}
                    onResolved={onResolved}
                />,
            );
            expect(screen.queryByRole("button", { name: "Accept all" })).toBeNull();

            announceDocRevisionsResolved({ documentId: "document-1", ids: ["4"], verb: "reject" });

            await waitFor(() => expect(onResolved).toHaveBeenCalledOnce());
        });

        it("records it once when the same answer is on screen twice", async () => {
            const onResolved = vi.fn();
            render(<>{section({ onResolved }, "first")}{section({ onResolved }, "second")}</>);

            announceDocRevisionsResolved({ documentId: "document-1", ids: ["8"], verb: "accept" });

            await waitFor(() => expect(onResolved).toHaveBeenCalledOnce());
            expect(resolveDocumentEdit).toHaveBeenCalledExactlyOnceWith("document-1", "edit-1", "accept");
        });
    });
});
