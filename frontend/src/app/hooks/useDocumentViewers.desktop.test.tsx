import { useLayoutEffect } from "react";
import { render } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

// The desktop app (frontend/desktopBuild.ts): a tab's Download is Show in
// Finder, because the open document is a file in the person's folder.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));

const { showDocumentFile, listDocumentVersions } = vi.hoisted(() => ({
    showDocumentFile: vi.fn(),
    listDocumentVersions: vi.fn(),
}));
vi.mock("@/app/lib/desktopFiles", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/desktopFiles")>()),
    showDocumentFile,
}));
vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    listDocumentVersions,
}));
vi.mock("@/app/lib/downloadDocument", () => ({ downloadDocumentFile: vi.fn() }));

import { downloadDocumentFile } from "@/app/lib/downloadDocument";
import { useDocumentViewers } from "./useDocumentViewers";

function setup() {
    let viewers!: ReturnType<typeof useDocumentViewers>;
    function Harness() {
        const value = useDocumentViewers();
        useLayoutEffect(() => {
            viewers = value;
        });
        return value.confirmation;
    }
    render(<Harness />);
    return () => viewers;
}

beforeEach(() => {
    vi.clearAllMocks();
    listDocumentVersions.mockResolvedValue({ current_version_id: "v2", versions: [] });
});

it("shows the open document's file and downloads nothing", async () => {
    showDocumentFile.mockResolvedValue(true);
    const viewers = setup();
    const live = vi.fn().mockResolvedValue(undefined);
    viewers().registerDownload("tab", live);
    await viewers().download("tab", "doc", "v2", "Lease.docx");
    expect(showDocumentFile).toHaveBeenCalledWith("doc");
    expect(live).not.toHaveBeenCalled();
    expect(downloadDocumentFile).not.toHaveBeenCalled();
});

it("downloads when there is no file to show", async () => {
    showDocumentFile.mockResolvedValue(false);
    const viewers = setup();
    await viewers().download("tab", "doc", "v2", "Lease.docx");
    expect(downloadDocumentFile).toHaveBeenCalledWith("doc", "v2", "Lease.docx");
});

it("downloads an earlier version, which is not the file in the folder", async () => {
    const viewers = setup();
    await viewers().download("tab", "doc", "v1", "Lease.docx");
    expect(showDocumentFile).not.toHaveBeenCalled();
    expect(downloadDocumentFile).toHaveBeenCalledWith("doc", "v1", "Lease.docx");
});

it("downloads edits the file in the folder does not hold yet", async () => {
    const viewers = setup();
    const live = vi.fn().mockResolvedValue(undefined);
    viewers().registerDownload("tab", live);
    viewers().registerCloseGuard("tab", {
        hasUnsavedChanges: () => true,
        prepareClose: vi.fn(),
        discard: vi.fn(),
    });
    await viewers().download("tab", "doc", "v2", "Lease.docx");
    expect(live).toHaveBeenCalledOnce();
    expect(showDocumentFile).not.toHaveBeenCalled();
});

// Asked to download an earlier version; the tab was switched to another
// version while Mike was finding out that the earlier one is not the file in
// the folder. What is downloaded is the version that was asked for.
it("downloads the version that was asked for when the tab has moved on meanwhile", async () => {
    const viewers = setup();
    const first = vi.fn().mockResolvedValue(undefined);
    const second = vi.fn().mockResolvedValue(undefined);
    viewers().registerDownload("tab", first);
    let answer!: (value: unknown) => void;
    listDocumentVersions.mockReturnValue(
        new Promise((resolve) => {
            answer = resolve;
        }),
    );

    const asked = viewers().download("tab", "doc", "v1", "Lease.docx");
    viewers().registerDownload("tab", second);
    answer({ current_version_id: "v2", versions: [] });
    await asked;

    expect(second).not.toHaveBeenCalled();
    expect(first).not.toHaveBeenCalled();
    expect(downloadDocumentFile).toHaveBeenCalledWith("doc", "v1", "Lease.docx");
});
