import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The desktop app (frontend/desktopBuild.ts): a document Mike wrote or
// edited is a file in the person's folder, so its card shows it there.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));

const { showDocumentFile, listDocumentVersions, authenticatedFetch } = vi.hoisted(() => ({
    showDocumentFile: vi.fn(),
    listDocumentVersions: vi.fn(),
    authenticatedFetch: vi.fn(),
}));
vi.mock("@/app/lib/desktopFiles", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/desktopFiles")>()),
    showDocumentFile,
}));
vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    listDocumentVersions,
}));
vi.mock("@/app/lib/authEvents", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/authEvents")>()),
    authenticatedFetch,
}));

import { DocDownloadBlock } from "./EventBlocks";

function renderCard(versionId = "v2") {
    render(
        <DocDownloadBlock
            filename="Lease.docx"
            download_url="/documents/doc-1/download"
            documentId="doc-1"
            versionId={versionId}
            onOpen={vi.fn()}
        />,
    );
}

beforeEach(() => {
    vi.clearAllMocks();
    listDocumentVersions.mockResolvedValue({ current_version_id: "v2", versions: [] });
    authenticatedFetch.mockResolvedValue({ ok: true, blob: async () => new Blob(["x"]) });
    URL.createObjectURL = vi.fn(() => "blob:lease");
    URL.revokeObjectURL = vi.fn();
});

describe("DocDownloadBlock in the desktop app", () => {
    it("shows the document's file in Finder", async () => {
        showDocumentFile.mockResolvedValue(true);
        renderCard();
        expect(screen.queryByRole("button", { name: /Download/ })).toBeNull();
        await userEvent.click(
            screen.getByRole("button", { name: "Show Lease.docx in Finder" }),
        );
        await waitFor(() => expect(showDocumentFile).toHaveBeenCalledWith("doc-1"));
        expect(authenticatedFetch).not.toHaveBeenCalled();
    });

    it("downloads when the file cannot be shown", async () => {
        showDocumentFile.mockResolvedValue(false);
        renderCard();
        await userEvent.click(
            screen.getByRole("button", { name: "Show Lease.docx in Finder" }),
        );
        await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
    });

    it("downloads a version the folder no longer holds", async () => {
        renderCard("v1");
        await userEvent.click(
            screen.getByRole("button", { name: "Show Lease.docx in Finder" }),
        );
        await waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(1));
        expect(showDocumentFile).not.toHaveBeenCalled();
    });

    it("keeps Download for a file that is not a document of the person's", () => {
        render(<DocDownloadBlock filename="Export.xlsx" download_url="/exports/1" />);
        expect(screen.getByRole("button", { name: "Download Export.xlsx" })).toBeVisible();
    });
});
